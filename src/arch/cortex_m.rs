//! Cortex-M port: `SysTick` as the cycle-exact slice timer, `PendSV` as the
//! context switch, and hand-written Thumb assembly for the register frame.
//!
//! # Why this is the "real" backend
//! Everything else in this kernel is `core` code; on Cortex-M the timing is
//! *hardware* timing:
//!
//! * the slice is `SysTick->LOAD + 1` core cycles — 1 ms at 168 MHz is exactly
//!   168 000 cycles, not "about a millisecond";
//! * `SysTick` **free-runs**: no switch ever touches it, so tick N fires exactly
//!   N × slice cycles after `configure`, whatever the tasks do. Quanta are whole
//!   ticks on that grid, which is what makes the timeline computable before the
//!   code runs. A task switched in *between* ticks (its predecessor blocked,
//!   yielded or finished early) starts mid-tick, so its first tick is partial:
//!   the grid is kept, not the task's start time;
//! * the switch itself is `stmdb`/`ldmia` of R4–R11 plus `bx 0xFFFFFFFD`, i.e.
//!   a few dozen cycles (~0.2 µs at 168 MHz), with jitter of a handful of cycles
//!   unless a higher-priority IRQ is in flight.
//!
//! # Stack model (documented because it is unusual but deliberate)
//! * **Task 0 (`main`)** runs on **MSP** — the stack the linker set up. The
//!   kernel marks its TCB with [`crate::tcb::TCB_FLAG_USE_MSP`] and `PendSV`
//!   returns with `0xFFFFFFF9` for it, `0xFFFFFFFD` (PSP) for everything else.
//!   That is what lets `scheduler_init()` adopt the running `main` without
//!   copying or relocating a live C stack (which cannot be done safely).
//!   Consequence, and it is the standard small-RTOS arrangement: MSP doubles as
//!   the kernel/ISR stack, so keep `main` light or make it the idle loop and put
//!   heavy work in spawned tasks.
//! * **Every spawned task** gets its own stack from the kernel arena and runs on
//!   PSP.
//!
//! # Frame layout built for a new task (ascending addresses)
//! ```text
//!   [R4..R11] [R0=tcb] [R1] [R2] [R3] [R12] [LR] [PC=trampoline] [xPSR]
//!    ^ sp points here                 (hardware-pushed exception frame)   ^ stack top
//! ```
//! `R0` carries the trampoline's argument because `PendSV` only ever touches
//! R4–R11 (plus the hardware frame restore), and `xPSR` has the Thumb bit set,
//! so the very first `bx 0xFFFFFFFD` lands in Rust at
//! [`crate::trampoline::task_trampoline`].
//!
//! On hard-float targets (`*-eabihf`) the software part is `[R4..R11][EXC_RETURN]`, preceded by
//! `S16..S31` for a task whose frame is an FP one.
//!
//! # FPU
//! * **Soft-float targets** (`thumbv6m`, `thumbv7m`, `thumbv7em-none-eabi`, ...) never execute an
//!   FP instruction, so there is no FP state to switch and `FPCCR` is not touched.
//! * **Hard-float targets** (`thumbv7em-none-eabihf`, `thumbv8m.main-none-eabihf`) keep automatic
//!   and lazy FP state preservation on, and `PendSV` saves S16–S31 plus the per-task EXC_RETURN
//!   when the interrupted task's frame is an extended one, exactly like FreeRTOS's `ARM_CM4F`
//!   port. The first FP instruction in `PendSV` (the `vstmdb`) makes the hardware finish the lazy
//!   S0–S15 save into the outgoing task's frame, which is what keeps lazy stacking and a stack
//!   switch from corrupting each other. An earlier revision disabled lazy stacking and saved no
//!   S-registers at all, so two hard-float tasks silently shared one register file.

use crate::config::{ConfigError, PlatformLimits, SchedulerConfig, Slice};
use crate::tcb::{TaskControlBlock, KERNEL, TCB_FLAG_USE_MSP, TCB_SP_OFFSET};
use core::arch::asm;
use core::ptr::{read_volatile, write_volatile};

// ---------------------------------------------------------------------------
// Memory-mapped registers
// ---------------------------------------------------------------------------

const SYST_CSR: u32 = 0xE000_E010; // control/status
const SYST_RVR: u32 = 0xE000_E014; // reload value
const SYST_CVR: u32 = 0xE000_E018; // current value (writing any value clears it)
/// Log every Nth tick through the application sink, for diagnosing a system that stops making
/// progress. Zero (the shipped value) means silence.
const TRACE_EVERY: u64 = 0;

const SHPR3: u32 = 0xE000_ED20; // SysTick + PendSV priorities
const ICSR: u32 = 0xE000_ED04; // interrupt control/state (PENDSVSET)
#[cfg(target_abi = "eabihf")]
const FPCCR: u32 = 0xE000_EF34; // floating-point context control
const DEMCR: u32 = 0xE000_EDFC; // debug exception/monitor control (TRCENA)
const DWT_CTRL: u32 = 0xE000_1000;
const DWT_CYCCNT: u32 = 0xE000_1004;

const ICSR_PENDSVSET: u32 = 1 << 28;
/// FPCCR: automatic FP state preservation on exception entry (CMSIS `FPU_FPCCR_ASPEN_Pos` 31).
#[cfg(target_abi = "eabihf")]
const FPCCR_ASPEN: u32 = 1 << 31;
/// FPCCR: lazy FP state preservation (CMSIS `FPU_FPCCR_LSPEN_Pos` 30).
#[cfg(target_abi = "eabihf")]
const FPCCR_LSPEN: u32 = 1 << 30;
/// EXC_RETURN: return to Thread mode, use PSP, basic (non-FP) frame.
#[cfg(target_abi = "eabihf")]
const EXC_RETURN_THREAD_PSP: u32 = 0xFFFF_FFFD;
const SYST_CSR_ENABLE: u32 = 1 << 0;
const SYST_CSR_TICKINT: u32 = 1 << 1;
const SYST_CSR_CLKSOURCE: u32 = 1 << 2; // processor clock (1) vs external ref (0)

/// `SysTick` has a 24-bit reload register.
const MAX_SLICE_CYCLES: u64 = 0x00FF_FFFF;
/// Below this the slice is shorter than the switch itself.
///
/// The switch costs roughly: PendSV entry ~12–16 cycles + `stmdb`/`ldmia` ~28
/// cycles + the Rust `schedule_next` (a few tens of cycles) ≈ 60–100 cycles, so
/// 100 cycles is the smallest slice that still leaves most of the slice to the
/// task. Asking for less is rejected rather than silently producing a kernel
/// that spends all its time switching.
const MIN_SLICE_CYCLES: u64 = 100;

/// Timer frequency used for cycle↔time conversion *before* init.
///
/// The core clock is a configuration input on bare metal — there is no portable
/// way for a kernel to discover it. Once `scheduler_init*` has run,
/// `KERNEL.config.timer_hz` holds the real value and this nominal one is unused.
const NOMINAL_HZ: u32 = 16_000_000;

#[inline]
unsafe fn rd(addr: u32) -> u32 {
    read_volatile(addr as *const u32)
}
#[inline]
unsafe fn wr(addr: u32, value: u32) {
    write_volatile(addr as *mut u32, value);
}

/// The core clock the kernel was configured with (0 before init).
fn configured_hz() -> u32 {
    unsafe { *KERNEL.config.get() }.timer_hz
}

/// 0 = unknown, 1 = this core has a usable `DWT->CYCCNT`, 2 = it does not.
static DWT_OK: core::sync::atomic::AtomicU32 = core::sync::atomic::AtomicU32::new(0);
/// `DWT->CYCCNT` at the previous timer tick, for period-accuracy measurement.
static LAST_TICK_CYCLES: core::sync::atomic::AtomicU32 = core::sync::atomic::AtomicU32::new(0);

fn cycles_to_ns_with(hz: u32, cycles: u32) -> u64 {
    if hz == 0 {
        return 0;
    }
    ((cycles as u128) * 1_000_000_000u128 / hz as u128) as u64
}

pub fn cycles_to_ns(cycles: u32) -> u64 {
    let hz = configured_hz();
    cycles_to_ns_with(if hz == 0 { NOMINAL_HZ } else { hz }, cycles)
}

// ---------------------------------------------------------------------------
// Critical sections: PRIMASK
// ---------------------------------------------------------------------------

/// Snapshot of `PRIMASK` taken when the critical section was entered.
pub type CriticalToken = u32;

/// Mask interrupts, returning the previous `PRIMASK`.
///
/// `PRIMASK` is used rather than `BASEPRI` because `BASEPRI` does not exist on
/// ARMv6-M (Cortex-M0/M0+), and this kernel stays single-source across
/// `thumbv6m`, `thumbv7m` and `thumbv8m.main`. Masking all interrupts rather
/// than only those below a level is also what keeps `spawn` safe when called
/// from a device ISR.
///
/// # Safety
/// Pair with exactly one [`critical_exit`].
pub unsafe fn critical_enter() -> CriticalToken {
    let primask: u32;
    asm!("mrs {}, PRIMASK", out(reg) primask, options(nomem, nostack, preserves_flags));
    asm!("cpsid i", options(nomem, nostack, preserves_flags));
    primask
}

/// Restore the interrupt state saved by [`critical_enter`].
///
/// # Safety
/// `token` must come from the matching [`critical_enter`].
pub unsafe fn critical_exit(token: CriticalToken) {
    if token & 1 == 0 {
        // `isb`: lowering the execution priority with CPS is only guaranteed to be seen by
        // instructions after an ISB (or an exception entry/return). Without it, a PendSV that a
        // blocking call pended inside the section may be taken some instructions later on cores
        // with deeper pipelines (M7, M33, M55, M85), and `parks_synchronously() == true` would be
        // an implementation accident rather than an architectural guarantee.
        asm!("cpsie i", "isb", options(nomem, nostack, preserves_flags));
    }
}

// ---------------------------------------------------------------------------
// The context switch: SysTick_Handler (pends) + PendSV_Handler (switches)
// ---------------------------------------------------------------------------

/// `SysTick` handler.
///
/// Deliberately trivial: it only sets `PENDSVSET` so the actual switch happens
/// in `PendSV`, which has the lowest priority and therefore never preempts
/// another exception handler. Doing the switch in the tick handler instead would
/// make it re-entrant with respect to every other ISR.
///
/// When `Measure::Cycles` is configured *and* the core has a cycle counter, the
/// handler also measures how far this tick landed from its ideal boundary. That
/// number — not a claim — is the kernel's timing accuracy on this part, and it
/// is visible through `scheduler::stats().worst_period_error_ns`.
#[no_mangle]
pub unsafe extern "C" fn SysTick_Handler() {
    if DWT_OK.load(core::sync::atomic::Ordering::Relaxed) == 1
        && (*KERNEL.config.get()).measure == crate::tcb::Measure::Cycles
    {
        let now = rd(DWT_CYCCNT);
        let last = LAST_TICK_CYCLES.load(core::sync::atomic::Ordering::Relaxed);
        if last != 0 {
            let period = now.wrapping_sub(last);
            let want = (*KERNEL.config.get()).slice_cycles;
            let err = period.abs_diff(want);
            crate::scheduler::record_period_error(err);
        }
        LAST_TICK_CYCLES.store(now, core::sync::atomic::Ordering::Relaxed);
    }
    // Count the tick and wake anything whose deadline has passed. Without this call the
    // kernel's clock never advances on Cortex-M: `scheduler::tick_count()` stays 0
    // forever, `sleep_ticks()` can never wake (its deadline sweep lives in `on_tick`),
    // `try_lock_for` never times out, and every `ticks > 0` invariant fails — while the
    // machine looks perfectly healthy, because the switches still happen.
    //
    // Inside a critical section: device interrupts outrank SysTick (see `start_timer`), and one
    // that calls `spawn`, `wake` or `Signal::set` would otherwise edit the tree while this walk
    // is half-way through it. Their own critical sections cannot stop that, because the handler
    // they preempted holds none.
    let g = crate::critical::enter();
    unsafe { crate::scheduler::on_tick() };
    drop(g);
    // Temporary diagnostic, off unless TRACE_EVERY is set: report the tick through the
    // application log sink. If these lines stop while a sleeper waits, the tick is not running
    // while the CPU idles; if they keep coming while the sleeper stays asleep, the wake is what
    // fails. It is a two-run experiment that needs no probe-side tooling.
    if TRACE_EVERY != 0 && (*KERNEL.ticks.get()).is_multiple_of(TRACE_EVERY) {
        crate::app_support::log_fmt(format_args!("rrkernel: tick {}", *KERNEL.ticks.get()));
    }
    wr(ICSR, ICSR_PENDSVSET);
}

/// Kernel half of the switch, called from `PendSV_Handler` (symbol referenced by
/// the assembly via `sym`).
///
/// Interrupts are masked across the ring walk so a device ISR that calls
/// `thread::spawn` can never observe a half-updated ring. The mask window is a
/// few dozen cycles and does not delay the *next* tick: `SysTick` counts in
/// hardware, so only this switch is postponed, never the period.
///
/// It also reclaims finished tasks here, because `PendSV` runs on the kernel
/// stack (MSP) and can therefore safely release a dead task's PSP stack.
#[no_mangle]
unsafe extern "C" fn rrkernel_schedule_next() -> *mut TaskControlBlock {
    let guard = crate::critical::enter();
    crate::scheduler::reclaim_finished_tasks();
    let t0 = if DWT_OK.load(core::sync::atomic::Ordering::Relaxed) == 1 {
        rd(DWT_CYCCNT)
    } else {
        0
    };
    let next = crate::scheduler::schedule_next();
    if t0 != 0 && (*KERNEL.config.get()).measure == crate::tcb::Measure::Cycles {
        let dt = rd(DWT_CYCCNT).wrapping_sub(t0);
        crate::scheduler::record_latency(dt);
    }
    drop(guard);
    next
}

/// Idle wait: called from `PendSV` when the ring has nothing runnable, once per check.
///
/// Three things, in this order:
///
/// 1. **count the wait** — this is the only trustworthy way to tell a sleeping idle path from a
///    spinning one on this part. `DWT->CYCCNT` advances at full rate across the idle window even
///    free-running (measured 997 per mille on an STM32F103C8), so it cannot distinguish them. If
///    this counter grows by ~1 per tick the core is sleeping; if it grows by millions per tick it
///    is spinning.
/// 2. **drop the switch request this loop has already serviced.** The tick handler pends `PendSV`
///    on *every* tick, and since we are inside `PendSV` that request can never be taken, so it
///    stays latched. `WFI` completes immediately while any exception is pending — that is what
///    turns this branch into a busy loop, which is exactly what `idle_waits` is there to detect.
/// 3. **sleep** until an interrupt arrives (`SysTick`, a device IRQ, or a spawn's kick), then
///    return so the asm can re-run the switch.
///
/// Unless a debugger is attached (`DHCSR.C_DEBUGEN`, set by a probe and cleared only by a
/// power-on reset): then it returns without `wfi`, so the idle loop spins. Measured on an
/// STM32F103C8 with an ST-Link V2: while the core sits in `wfi`, the probe's reads of RAM and
/// peripherals randomly return zeros, even with `DBGMCU_CR.DBG_SLEEP` set (flash reads stay
/// correct). probe-rs then never finds the RTT control block, or loses it, and the terminal stays
/// silent for any program that idles. A board that has not seen a probe since power-on still
/// sleeps. Under a probe `idle_waits` therefore counts spins, not sleeps.
///
/// # Safety
/// Called only from the `PendSV` idle branch, on the kernel stack.
#[no_mangle]
pub unsafe extern "C" fn rrkernel_idle_wait() {
    *KERNEL.idle_waits.get() += 1;
    // SCB->ICSR = PENDSVCLR: write 1 to clear the pending flag we have just serviced.
    core::ptr::write_volatile(0xE000_ED04 as *mut u32, 0x0800_0000);
    // DHCSR bit 0 = C_DEBUGEN: a debugger has enabled halting debug since power-on.
    let dhcsr = core::ptr::read_volatile(0xE000_EDF0 as *const u32);
    if dhcsr & 1 == 0 {
        asm!("wfi", options(nomem, nostack, preserves_flags));
    }
}

/// Number of times the switch path found nothing runnable and went to its idle wait.
///
/// Divide by `stats().ticks` to see whether the idle path is sleeping (~1 per tick) or spinning
/// (thousands per tick).
pub fn idle_waits() -> u64 {
    let g = crate::critical::enter();
    let n = unsafe { *KERNEL.idle_waits.get() };
    drop(g);
    n
}

/// `PendSV` handler: the entire context switch.
///
/// Register discipline: `PendSV` is a naked handler with no prologue. It saves
/// the interrupted task's R4–R11 (the caller-saved registers are already in the
/// hardware exception frame on that task's stack), stores the resulting SP into
/// `[current_tcb + sp]`, asks Rust for the next task, restores that task's
/// R4–R11, and returns with the right `EXC_RETURN` for the successor's stack (PSP for
/// spawned tasks, MSP for the adopted `main`).
///
/// `thumbv6m`-safe subset only: `mrs/msr`, `stmdb/ldmia`, `cmp`+`beq`, `lsls`,
/// `wfi`, `bx` — no `it` blocks, no `cbz` (which is Thumb-2/ARMv7-M only), no
/// Thumb-2-only forms.
#[cfg(not(target_abi = "eabihf"))]
#[no_mangle]
#[unsafe(naked)]
pub unsafe extern "C" fn PendSV_Handler() {
    core::arch::naked_asm!(
        "isb",
        // r1 = current_tcb (KERNEL.current_tcb is at offset 0 of KERNEL).
        "ldr   r3, ={kernel}",
        "ldr   r1, [r3]",
        "cmp   r1, #0",
        "beq   2f",
        // r0 = the interrupted task's stack pointer. PSP for spawned tasks, but **MSP
        // for task 0**: the context `adopt_current_task` inherited runs on MSP, and the
        // hardware pushed its exception frame there. Reading PSP for task 0 publishes 0
        // as its saved SP, and the restore below then loads MSP = 0 — an exception
        // return from address 0. That is precisely the failure both targets produced:
        // "misaligned PC is UNPREDICTABLE" on QEMU and an imprecise BusFault inside
        // PendSV on an STM32F103.
        "mrs   r0, psp",
        "ldrb  r2, [r1, #{flags_off}]",
        "lsls  r2, r2, #31",
        "beq   1f",
        "mrs   r0, msp",
        // Task 0's registers are about to be saved *below* MSP, on the stack that every
        // interrupt preempting PendSV also uses. Reserve that space first by moving MSP
        // below it. Saving first and moving MSP afterwards (which is what this did) left a
        // window in which SysTick or any device IRQ stacked its exception frame on top of
        // the half-saved R4-R11; task 0 then resumed with that frame's LR/PC/xPSR in
        // R9-R11 and faulted on its next access through them (UNALIGNED, seen in QEMU).
        // This also keeps the `bl {sched}` below from pushing onto the saved frame.
        "subs  r0, r0, #32",
        "msr   msp, r0",
        "adds  r0, r0, #32",
        "1:",
        // Save the callee-saved registers and publish the new SP.
        //
        // R4-R11 are saved as two 16-bit `stmia`s rather than one Thumb-2
        // `stmdb {r4-r11}`: the 16-bit LDM/STM encoding can only address r0-r7,
        // so the high half is moved through r4-r7 after those have been stored.
        // This costs ~4 extra cycles on Cortex-M3+ and is what makes the same
        // source valid on Cortex-M0/M0+ as well.
        "subs  r0, r0, #32",
        "stmia r0!, {{r4-r7}}",
        "mov   r4, r8",
        "mov   r5, r9",
        "mov   r6, r10",
        "mov   r7, r11",
        "stmia r0!, {{r4-r7}}",
        "subs  r0, r0, #32",
        "str   r0, [r1, #{sp_off}]",
        // (For task 0, MSP already sits below the saved frame — see above. That is not
        // a permanent change: the restore path sets the final MSP/PSP from the
        // successor's saved SP before the return.)
        // 2: pick the next task in Rust (skips Dead nodes, updates the
        //    counters and the current-task register).
        "2:",
        "bl    {sched}",
        "cmp   r0, #0",
        "beq   4f",
        // r0 = next TCB (r0 is kept intact through the restore so `flags` can
        // be read afterwards), r1 = its saved SP.
        "ldr   r1, [r0, #{sp_off}]",
        "ldmia r1!, {{r4-r7}}",
        "ldr   r2, [r1, #0]",
        "mov   r8, r2",
        "ldr   r3, [r1, #4]",
        "mov   r9, r3",
        "ldr   r2, [r1, #8]",
        "mov   r10, r2",
        "ldr   r3, [r1, #12]",
        "mov   r11, r3",
        "adds  r1, r1, #16",
        // Bit 0 of `flags` selects the MSP (adopted main) vs PSP path.
        // `lsls` is used instead of `tst` because `tst reg, reg` does not exist
        // on ARMv6-M.
        "ldrb  r2, [r0, #{flags_off}]",
        "lsls  r2, r2, #31",
        "beq   3f",
        "msr   msp, r1",
        // SysTick is deliberately NOT touched here. It free-runs on a fixed grid
        // (tick N lands exactly N * slice cycles after start), which is what makes
        // the timeline computable in advance. Restarting it on every switch both
        // stretched each tick by the switch latency and let a task that yields
        // faster than one slice hold the counter off forever: no tick, no
        // wake-ups, no preemption.
        // Exception return, thread mode, MSP (0xFFFFFFF9).
        "ldr   r0, =0xFFFFFFF9",
        "bx    r0",
        // 3: PSP task: PSP exception return (0xFFFFFFFD).
        "3:",
        "msr   psp, r1",
        "ldr   r0, =0xFFFFFFFD",
        "bx    r0",
        // 4: nothing is runnable. Stay in the handler and wait for an interrupt
        //    (a new task being spawned re-pends PendSV); re-check after each
        //    wake-up instead of spinning.
        "4:",
        // Nothing runnable: hand the decision to Rust (`rrkernel_idle_wait`), which counts the
        // wait, drops the switch request this loop has already serviced, and then sleeps.
        //
        // In Rust rather than inline in the asm body so that "is the idle path sleeping or
        // spinning?" is answerable at all: on this part `DWT->CYCCNT` keeps advancing at full
        // rate across the idle window even with no debugger attached (measured 997 per mille,
        // free-running), so the cycle counter cannot tell the two apart. The counter can.
        "bl    {idle}",
        "b     2b",
        kernel = sym KERNEL,
        sched = sym rrkernel_schedule_next,
        idle = sym rrkernel_idle_wait,
        sp_off = const TCB_SP_OFFSET,
        flags_off = const crate::tcb::TCB_FLAGS_OFFSET,
    );
}

/// `PendSV` for hard-float targets (`*-eabihf`): the same switch, plus the FPU context.
///
/// A hard-float image keeps floating-point values in S0-S31 across any instruction, so a switch
/// that ignores them hands one task's floats to the next. The scheme is the standard one (it is
/// what FreeRTOS's `ARM_CM4F` port does), and it rests on two hardware facts:
///
/// * the exception return value (EXC_RETURN, in LR on entry) says, in bit 4, whether the
///   interrupted context had an active FP context: 0 means the hardware stacked an *extended*
///   frame with room for S0-S15 + FPSCR, which lazy preservation fills in on the first FP
///   instruction executed after entry;
/// * S16-S31 are callee-saved and the hardware never stacks them.
///
/// So the software frame is `[R4-R11, EXC_RETURN]`, preceded by `S16-S31` only when bit 4 is 0.
/// The `vstmdb` is itself the first FP instruction, which makes the hardware complete the lazy
/// S0-S15 save into the *outgoing* task's frame before anything else can touch those registers.
/// EXC_RETURN is saved per task and returned through on restore, so each task resumes with the
/// frame type and the stack (bit 2: PSP or MSP) it was interrupted with; the interrupted stack is
/// read from the same bit instead of from the TCB flag.
///
/// Thumb-2 only, which every hard-float Cortex-M has (ARMv7E-M, ARMv8-M Mainline).
#[cfg(all(target_abi = "eabihf", rrkernel_fpv5))]
macro_rules! pendsv_fpu {
    () => {
        ".fpu fpv5-sp-d16"
    };
}
#[cfg(all(target_abi = "eabihf", not(rrkernel_fpv5)))]
macro_rules! pendsv_fpu {
    () => {
        ".fpu fpv4-sp-d16"
    };
}
#[cfg(target_abi = "eabihf")]
#[no_mangle]
#[unsafe(naked)]
pub unsafe extern "C" fn PendSV_Handler() {
    core::arch::naked_asm!(
        // Tell the assembler there is an FPU. Rust 1.88 to at least 1.97 assemble naked
        // functions without the target's FP features, so `vstmdb`/`vldmia` below fail there
        // with "instruction requires: fp registers". The value is the one the compiler itself
        // declares for the target, so the machine code and build attributes stay the same.
        pendsv_fpu!(),
        "ldr   r3, ={kernel}",
        "ldr   r1, [r3]",
        "cmp   r1, #0",
        "beq   2f",
        // r0 = the stack the hardware stacked the interrupted context on (EXC_RETURN bit 2).
        "mrs   r0, psp",
        "tst   lr, #4",
        "bne   1f",
        "mrs   r0, msp",
        // Task 0 runs on MSP, which every handler preempting PendSV also uses: move MSP below
        // the largest software frame (9 words + 16 S-registers = 100 bytes, 104 keeps 8-byte
        // alignment) *before* writing it, so no interrupt can stack on top of it.
        "sub   r2, r0, #104",
        "msr   msp, r2",
        "1:",
        "tst   lr, #0x10",
        "it    eq",
        "vstmdbeq r0!, {{s16-s31}}",
        "stmdb r0!, {{r4-r11, lr}}",
        "str   r0, [r1, #{sp_off}]",
        "2:",
        "bl    {sched}",
        "cmp   r0, #0",
        "beq   4f",
        "ldr   r1, [r0, #{sp_off}]",
        "ldmia r1!, {{r4-r11, lr}}",
        "tst   lr, #0x10",
        "it    eq",
        "vldmiaeq r1!, {{s16-s31}}",
        // Resume on the stack the task was interrupted on. SysTick is not touched (see above).
        "tst   lr, #4",
        "ite   eq",
        "msreq msp, r1",
        "msrne psp, r1",
        "isb",
        "bx    lr",
        // Nothing runnable: the same idle path as the soft-float handler. LR is reloaded from
        // the chosen task's frame above, so the calls here may clobber it.
        "4:",
        "bl    {idle}",
        "b     2b",
        kernel = sym KERNEL,
        sched = sym rrkernel_schedule_next,
        idle = sym rrkernel_idle_wait,
        sp_off = const TCB_SP_OFFSET,
    );
}

// The vector table of a `cortex-m-rt` application (and of most device crates) names the
// core exceptions *without* the `_Handler` suffix and installs a table of its own.
// Without these two thunks such an application routes `SysTick` and `PendSV` to
// `DefaultHandler`, so the kernel's tick and switch entry points are never entered —
// and the symptom is merely "nothing happens", which is a miserable thing to debug.
//
// They are single branches, so the handler is entered exactly as if the vector had
// pointed at it directly: no extra stack frame, no ABI difference, nothing to unwind.
// Both conventions therefore work:
//
//   * a hand-written table points at `SysTick_Handler` / `PendSV_Handler`
//     (`firmware-cortex-m` does this);
//   * `cortex-m-rt` points at `SysTick` / `PendSV` and lands in the same code.
//
// `.thumb_func` is load-bearing: it sets bit 0 in the symbol's value, which is what a
// vector table entry needs in order to enter Thumb state rather than taking a
// UsageFault on the first instruction.
core::arch::global_asm!(
    r#"
    .syntax unified
    .thumb

    .section .text.SysTick_linkname, "ax", %progbits
    .thumb_func
    .global SysTick
    .type SysTick, %function
SysTick:
    b     SysTick_Handler

    .section .text.PendSV_linkname, "ax", %progbits
    .thumb_func
    .global PendSV
    .type PendSV, %function
PendSV:
    b     PendSV_Handler
"#
);

/// Ask for an immediate context switch. The pending `PendSV` runs as soon as
/// this critical section (if any) exits — not on the next tick.
pub fn request_switch() {
    unsafe {
        wr(ICSR, ICSR_PENDSVSET);
        // DSB: the store reaches the NVIC. ISB: the pended exception is recognised before the
        // next instruction, when interrupts are enabled (the same pair FreeRTOS's portYIELD uses).
        asm!("dsb", "isb", options(nomem, nostack, preserves_flags));
    }
}

// ---------------------------------------------------------------------------
// Timer configuration
// ---------------------------------------------------------------------------

pub fn platform_limits() -> PlatformLimits {
    let hz = configured_hz();
    let hz = if hz == 0 { NOMINAL_HZ } else { hz };
    PlatformLimits {
        min_slice_ns: cycles_to_ns_with(hz, MIN_SLICE_CYCLES as u32),
        max_slice_ns: Some(cycles_to_ns_with(hz, MAX_SLICE_CYCLES as u32)),
        timer_hz: hz,
        timer_note: "SysTick, processor clock, 24-bit reload (cycle-exact slice)",
    }
}

pub fn plan_timer(cfg: &SchedulerConfig) -> Result<crate::arch::TimerPlan, ConfigError> {
    let hz = cfg.timer_hz;
    if hz == 0 {
        // Without the core clock the reload value cannot be computed, and
        // guessing would silently give the wrong slice.
        return Err(ConfigError::TimerClockRequired);
    }
    let cycles = match cfg.slice {
        Slice::Cycles(c) => c as u64,
        other => other.to_cycles(hz),
    };
    if cycles == 0 {
        return Err(ConfigError::ZeroSlice);
    }
    if cycles < MIN_SLICE_CYCLES {
        return Err(ConfigError::SliceBelowPlatformMinimum {
            requested_ns: cycles_to_ns_with(hz, cycles as u32),
            minimum_ns: cycles_to_ns_with(hz, MIN_SLICE_CYCLES as u32),
        });
    }
    if cycles > MAX_SLICE_CYCLES {
        return Err(ConfigError::SliceAboveTimerRange {
            requested_ns: cycles_to_ns_with(hz, cycles.min(u32::MAX as u64) as u32),
            maximum_ns: cycles_to_ns_with(hz, MAX_SLICE_CYCLES as u32),
        });
    }
    Ok(crate::arch::TimerPlan {
        slice_ns: cycles_to_ns_with(hz, cycles as u32),
        slice_cycles: cycles as u32,
        timer_hz: hz,
    })
}

/// Start `SysTick` and hand the tick path to it. Called once, from
/// `scheduler::init_with`, before any task has been spawned.
pub fn start_timer(plan: crate::arch::TimerPlan) -> Result<(), ConfigError> {
    unsafe {
        // FPU context (hard-float targets only). `PendSV` saves S16-S31 for a task whose
        // exception frame is an extended one, and the hardware stacks S0-S15 + FPSCR lazily
        // into the space it reserved in that frame. Both need automatic and lazy state
        // preservation on (ASPEN, LSPEN: the reset values, set here in case startup code
        // cleared them). A soft-float image never executes an FP instruction, so it never gets
        // an extended frame and the register is left alone - which also keeps cores that have
        // no FPU at all (M0/M0+/M3) away from an address they do not implement.
        #[cfg(target_abi = "eabihf")]
        wr(FPCCR, rd(FPCCR) | FPCCR_ASPEN | FPCCR_LSPEN);

        wr(SYST_CSR, 0); // stop while we reprogram it
        wr(SYST_RVR, plan.slice_cycles - 1); // period = RVR + 1 cycles
        wr(SYST_CVR, 0); // clear counter + COUNTFLAG

        set_exception_priorities();

        wr(
            SYST_CSR,
            SYST_CSR_CLKSOURCE | SYST_CSR_TICKINT | SYST_CSR_ENABLE,
        );

        // Enable the cycle counter for latency measurement, if this core has
        // one (Cortex-M3+; M0/M0+ silently ignore the write).
        let ok = dwt_enable();
        DWT_OK.store(
            if ok { 1 } else { 2 },
            core::sync::atomic::Ordering::Relaxed,
        );

        asm!("dsb", options(nomem, nostack, preserves_flags));
    }
    Ok(())
}

/// PendSV at the lowest priority the core implements, SysTick one implemented level above it.
///
/// * **PendSV lowest** is a correctness requirement, not a preference. PendSV returns straight to
///   Thread mode on another task's stack, so it must only ever run when no other handler is
///   active; if it preempted a device ISR, that return would be an illegal exception return
///   (an INVPC UsageFault on ARMv7-M, a HardFault on ARMv6-M) or would resume the wrong context.
/// * **SysTick above PendSV** is required too: the idle loop sits *inside* PendSV, and only an
///   exception that can preempt it can wake a sleeper. Being just above PendSV, it lets device
///   interrupts run first; `SysTick_Handler` takes a critical section for its tree walk.
///
/// Field positions are those of CMSIS (`SCB->SHP[10]` = PendSV at 0xE000ED22, `SCB->SHP[11]` =
/// SysTick at 0xE000ED23): bits 23:16 and 31:24 of SHPR3. An earlier revision wrote SysTick's
/// value into bits 23:22 - inside the PendSV field - which left PendSV at 0x7F (priority 7 of 16
/// on a 4-bit STM32, not the lowest) and SysTick at its reset value.
///
/// The number of implemented priority bits differs per chip (2 on ARMv6-M, 3 to 8 on ARMv7-M and
/// ARMv8-M) and unimplemented low bits read as zero, so the levels are discovered by writing 0xFF
/// and reading it back. SHPR3 is accessed as a whole word, which ARMv6-M requires.
unsafe fn set_exception_priorities() {
    wr(SHPR3, rd(SHPR3) | 0x00FF_0000); // PendSV = 0xFF, i.e. the lowest implemented level
    let lowest = (rd(SHPR3) >> 16) & 0xFF;
    let step = lowest & lowest.wrapping_neg(); // the least significant implemented bit
    let systick = lowest.wrapping_sub(step) & 0xFF;
    wr(SHPR3, (rd(SHPR3) & 0x00FF_FFFF) | (systick << 24));
}

/// Change the slice at run time: the counter is restarted, so the first slice
/// after a retune is a full one.
pub fn retune_timer(plan: crate::arch::TimerPlan) -> Result<(), ConfigError> {
    unsafe {
        let was_enabled = rd(SYST_CSR) & SYST_CSR_ENABLE != 0;
        wr(SYST_CSR, 0);
        wr(SYST_RVR, plan.slice_cycles - 1);
        wr(SYST_CVR, 0);
        if was_enabled {
            wr(
                SYST_CSR,
                SYST_CSR_CLKSOURCE | SYST_CSR_TICKINT | SYST_CSR_ENABLE,
            );
        }
    }
    Ok(())
}

/// Enable `DWT->CYCCNT` if the core provides it. Returns whether it worked.
///
/// Cortex-M0/M0+ have no cycle counter; the write is ignored and the read-back
/// check catches that instead of producing bogus latency numbers.
pub fn dwt_enable() -> bool {
    unsafe {
        wr(DEMCR, rd(DEMCR) | (1 << 24)); // TRCENA
        wr(DWT_CTRL, rd(DWT_CTRL) | 1); // CYCCNTENA
        rd(DWT_CTRL) & 1 != 0
    }
}

/// Free-running core cycle counter, or 0 if the core has none.
pub fn cycles_now() -> u32 {
    unsafe { rd(DWT_CYCCNT) }
}

// ---------------------------------------------------------------------------
// Task construction
// ---------------------------------------------------------------------------

/// Push one word onto a downward-growing stack.
#[inline]
unsafe fn push(sp: &mut *mut u32, value: u32) {
    *sp = (*sp).sub(1);
    write_volatile(*sp, value);
}

/// Turn the **calling** context into task 0.
///
/// Task 0 keeps using MSP, so nothing is relocated and no live C stack is
/// copied. `sp` is deliberately left null: `PendSV` saves it the first time this
/// task is switched away from, and by the time the scheduler can select it again
/// that save has already happened. (A switch *to* a task that was never switched
/// away from is impossible: the ring is circular, so returning to a task
/// requires having left it.)
pub unsafe fn adopt_current_task(tcb: *mut TaskControlBlock) -> Result<(), ConfigError> {
    unsafe {
        (*tcb).flags = TCB_FLAG_USE_MSP;
        (*tcb).stack_base = core::ptr::null_mut();
        (*tcb).stack_size = 0;
        (*tcb).sp = core::ptr::null_mut();
    }
    Ok(())
}

/// Build a fresh task: stack from the kernel arena plus an initial exception
/// frame whose program counter is [`crate::trampoline::task_trampoline`].
pub unsafe fn create_task(
    tcb: *mut TaskControlBlock,
    stack_size: usize,
) -> Result<(), crate::SpawnError> {
    // Worst-case alignment padding, so the 8-byte-aligned top is always inside
    // the block.
    let size = stack_size.max(256) + 8;
    let block = {
        let guard = crate::critical::enter();
        let p = unsafe { (*crate::scheduler::arena()).alloc(size, 8) };
        drop(guard);
        p
    };
    let block = match block {
        Some(p) => p,
        None => return Err(crate::SpawnError::ArenaExhausted),
    };

    unsafe {
        (*tcb).stack_base = block;
        (*tcb).stack_size = size - 8;
        (*tcb).flags = 0; // PSP task

        // The hardware exception frame must be 8-byte aligned; ARM stacks grow
        // down, so the top is the high address.
        let top = ((block as usize + size) & !7) as *mut u32;
        let mut sp = top;

        // --- hardware-pushed frame (highest address first) -----------------
        push(&mut sp, 0x0100_0000); // xPSR: Thumb bit set, no flags
        let entry = crate::trampoline::task_trampoline as *const () as usize as u32;
        push(&mut sp, entry | 1); // PC (Thumb bit required)
        push(&mut sp, 0xFFFF_FFF9); // LR: sentinel, the trampoline never returns
        push(&mut sp, 0); // R12
        push(&mut sp, 0); // R3
        push(&mut sp, 0); // R2
        push(&mut sp, 0); // R1
        push(&mut sp, tcb as u32); // R0 = trampoline's argument (the TCB)

        // --- software-saved frame, where `sp` ends up ------------------------
        // Hard-float `PendSV` also keeps EXC_RETURN per task, just above R4-R11: a new task
        // returns to Thread mode on PSP with a basic frame (no FP context yet).
        #[cfg(target_abi = "eabihf")]
        push(&mut sp, EXC_RETURN_THREAD_PSP);
        for _ in 0..8 {
            push(&mut sp, 0); // R11..R4
        }
        (*tcb).sp = sp as *mut u8;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Port plumbing
// ---------------------------------------------------------------------------

pub fn mark_running() {}

/// A finished task, on bare metal: the next `PendSV` is already pending (the
/// trampoline asked for it), so just idle until it takes the CPU away. This
/// stack is recycled by the kernel's deferred-free path *after* the switch, so
/// control never returns here.
pub fn exit_current_task_forever() -> ! {
    idle_forever()
}

/// Nothing is runnable: sleep until an interrupt arrives (`wfi`). The tick keeps
/// running, so a task spawned from an ISR is picked up immediately.
pub fn idle_forever() -> ! {
    loop {
        unsafe {
            asm!("wfi", options(nomem, nostack, preserves_flags));
        }
    }
}

/// Stop the kernel: mask interrupts and park. There is nothing to "exit" on bare
/// metal, so `code` is ignored — a firmware that wants a reset should issue one
/// itself (`SCB->AIRCR`).
pub fn shutdown(_code: i32) -> ! {
    unsafe {
        let _ = critical_enter(); // mask, forever
    }
    loop {
        core::hint::spin_loop();
    }
}

/// No per-task OS resources to release on bare metal: the stack and TCB are both
/// arena blocks and are freed by the same deferred-free pass.
pub unsafe fn on_task_reclaimed(_tcb: *mut TaskControlBlock) {}

/// Bare metal has no second thread, so nothing needs pinning: the reclaimer only
/// ever runs from `PendSV`, on the kernel stack, after the switch.
pub unsafe fn is_pinned(_tcb: *mut TaskControlBlock) -> bool {
    false
}

/// Whether a blocking call (`sleep`, `lock`, `park`) is guaranteed to have taken the caller off
/// the CPU **before it returns**.
///
/// `true` on this portrue here: the pending `PendSV` is taken the moment the blocking critical section ends.
///
/// This matters because a task measures its own sleep around the call: if the switch is
/// asynchronous, the task can observe `elapsed == 0` and think it woke up early, even though
/// the kernel booked the wait correctly. `examples/sleep_fidelity.rs` reports this property
/// and gates its strict assertions on it.
pub fn parks_synchronously() -> bool {
    true
}

/// The port's free-running cycle counter, where one is usable.
///
/// `Some` only when the counter exists *and* is known to keep counting while the core is idle.
/// `None` means "no counter here", never "a counter with a different unit" - a caller that gets
/// `None` must fall back to the tick clock (see `time::Instant`).
pub fn cycle_counter() -> Option<u32> {
    // `DWT_OK` is set during `configure`: 1 = this core has a usable CYCCNT. It keeps counting
    // while the core is idle - measured on an STM32F103C8: 997 per mille across an idle window in
    // which the wait counter proved one `wfi` per tick - which is what makes it usable as a clock.
    if DWT_OK.load(core::sync::atomic::Ordering::Relaxed) == 1 {
        Some(unsafe { rd(DWT_CYCCNT) })
    } else {
        None
    }
}

/// The frequency of [`cycle_counter`] in Hz (0 when there is no counter).
pub fn cycle_counter_hz() -> u32 {
    let hz = configured_hz();
    if hz == 0 {
        NOMINAL_HZ
    } else {
        hz
    }
}
