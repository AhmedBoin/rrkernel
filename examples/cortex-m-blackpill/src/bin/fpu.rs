//! FPU context check for hard-float builds: every task fills all 32 single-precision registers
//! and the FPSCR rounding mode with values of its own, spins long enough to be preempted several
//! times, then checks that every register came back. A switch that loses or mixes FPU state shows
//! up as a non-zero `corrupted` count.
//!
//! It only means something in a **hard-float** build, where tasks really own FPU state:
//!
//! ```text
//! cd examples/cortex-m-blackpill
//! cargo run --release --bin fpu --target thumbv7em-none-eabihf
//! ```
//!
//! The tree mixes the cases the switch has to handle: `main` (task 0, on MSP), leaves on PSP, two
//! leaves inside a group, FP tasks that block and wake, and an integer-only task whose frames
//! never carry FPU state.

#![no_std]
#![no_main]

use core::sync::atomic::{AtomicU32, Ordering};
use rrkernel::rrkernel;
use rrkernel::thread::{self, Parent};
use rrkernel::{configure, scheduler, Slice};
use rtt_target::rprintln;
use stm32f4xx_hal::{pac, prelude::*, rcc::Config};

const RUN_MS: u64 = 3000;
/// Spin iterations between filling and checking: a few ticks, so most rounds are preempted.
const SPINS: u32 = 20_000;
/// One seed per FP task. Bits 1:0 pick the FPSCR rounding mode, so neighbours differ there too.
const SEEDS: [u32; 5] = [
    0x1000_0000,
    0x2000_0101,
    0x3000_0202,
    0x4000_0303,
    0x5000_0400,
];

static ROUNDS: [AtomicU32; 5] = [const { AtomicU32::new(0) }; 5];
static CORRUPTED: AtomicU32 = AtomicU32::new(0);
static INT_RUNS: AtomicU32 = AtomicU32::new(0);

/// Fill S0-S31 with `seed + n` and FPSCR.RMode with `seed & 3`, spin, and count the registers
/// that no longer hold what was written (0 = this task's FPU state survived every preemption).
#[cfg(target_abi = "eabihf")]
fn fpu_round(seed: u32) -> u32 {
    let bad: u32;
    unsafe {
        core::arch::asm!(
            "vmrs {saved}, fpscr",
            "and  {t}, {seed}, #3",
            "lsl  {t}, {t}, #22",
            "bic  {u}, {saved}, #0x00C00000",
            "orr  {u}, {u}, {t}",
            "vmsr fpscr, {u}",
            "add  {t}, {seed}, #0",
            "vmov s0, {t}",
            "add  {t}, {seed}, #1",
            "vmov s1, {t}",
            "add  {t}, {seed}, #2",
            "vmov s2, {t}",
            "add  {t}, {seed}, #3",
            "vmov s3, {t}",
            "add  {t}, {seed}, #4",
            "vmov s4, {t}",
            "add  {t}, {seed}, #5",
            "vmov s5, {t}",
            "add  {t}, {seed}, #6",
            "vmov s6, {t}",
            "add  {t}, {seed}, #7",
            "vmov s7, {t}",
            "add  {t}, {seed}, #8",
            "vmov s8, {t}",
            "add  {t}, {seed}, #9",
            "vmov s9, {t}",
            "add  {t}, {seed}, #10",
            "vmov s10, {t}",
            "add  {t}, {seed}, #11",
            "vmov s11, {t}",
            "add  {t}, {seed}, #12",
            "vmov s12, {t}",
            "add  {t}, {seed}, #13",
            "vmov s13, {t}",
            "add  {t}, {seed}, #14",
            "vmov s14, {t}",
            "add  {t}, {seed}, #15",
            "vmov s15, {t}",
            "add  {t}, {seed}, #16",
            "vmov s16, {t}",
            "add  {t}, {seed}, #17",
            "vmov s17, {t}",
            "add  {t}, {seed}, #18",
            "vmov s18, {t}",
            "add  {t}, {seed}, #19",
            "vmov s19, {t}",
            "add  {t}, {seed}, #20",
            "vmov s20, {t}",
            "add  {t}, {seed}, #21",
            "vmov s21, {t}",
            "add  {t}, {seed}, #22",
            "vmov s22, {t}",
            "add  {t}, {seed}, #23",
            "vmov s23, {t}",
            "add  {t}, {seed}, #24",
            "vmov s24, {t}",
            "add  {t}, {seed}, #25",
            "vmov s25, {t}",
            "add  {t}, {seed}, #26",
            "vmov s26, {t}",
            "add  {t}, {seed}, #27",
            "vmov s27, {t}",
            "add  {t}, {seed}, #28",
            "vmov s28, {t}",
            "add  {t}, {seed}, #29",
            "vmov s29, {t}",
            "add  {t}, {seed}, #30",
            "vmov s30, {t}",
            "add  {t}, {seed}, #31",
            "vmov s31, {t}",
            "mov  {t}, {spins}",
            "1:",
            "subs {t}, {t}, #1",
            "bne  1b",
            "movs {bad}, #0",
            "vmov {t}, s0",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #0",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s1",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #1",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s2",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #2",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s3",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #3",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s4",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #4",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s5",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #5",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s6",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #6",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s7",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #7",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s8",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #8",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s9",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #9",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s10",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #10",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s11",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #11",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s12",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #12",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s13",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #13",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s14",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #14",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s15",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #15",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s16",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #16",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s17",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #17",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s18",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #18",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s19",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #19",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s20",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #20",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s21",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #21",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s22",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #22",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s23",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #23",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s24",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #24",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s25",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #25",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s26",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #26",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s27",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #27",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s28",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #28",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s29",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #29",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s30",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #30",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmov {t}, s31",
            "sub  {t}, {t}, {seed}",
            "cmp  {t}, #31",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmrs {t}, fpscr",
            "ubfx {t}, {t}, #22, #2",
            "and  {u}, {seed}, #3",
            "cmp  {t}, {u}",
            "it   ne",
            "addne {bad}, {bad}, #1",
            "vmsr fpscr, {saved}",
            seed = in(reg) seed,
            spins = in(reg) SPINS,
            t = out(reg) _,
            u = out(reg) _,
            saved = out(reg) _,
            bad = out(reg) bad,
            out("s0") _,
            out("s1") _,
            out("s2") _,
            out("s3") _,
            out("s4") _,
            out("s5") _,
            out("s6") _,
            out("s7") _,
            out("s8") _,
            out("s9") _,
            out("s10") _,
            out("s11") _,
            out("s12") _,
            out("s13") _,
            out("s14") _,
            out("s15") _,
            out("s16") _,
            out("s17") _,
            out("s18") _,
            out("s19") _,
            out("s20") _,
            out("s21") _,
            out("s22") _,
            out("s23") _,
            out("s24") _,
            out("s25") _,
            out("s26") _,
            out("s27") _,
            out("s28") _,
            out("s29") _,
            out("s30") _,
            out("s31") _,
            options(nomem, nostack),
        );
    }
    bad
}

/// A soft-float build has no FPU state to lose: the check is skipped and the verdict says so.
#[cfg(not(target_abi = "eabihf"))]
fn fpu_round(_seed: u32) -> u32 {
    0
}

/// One FP task: check rounds forever, and every eighth round sleep, so FP contexts also block,
/// wake and get switched out from inside the kernel rather than only by the tick.
fn fp_task(i: usize) -> ! {
    loop {
        let bad = fpu_round(SEEDS[i]);
        if bad != 0 {
            CORRUPTED.fetch_add(bad, Ordering::Relaxed);
        }
        let n = ROUNDS[i].fetch_add(1, Ordering::Relaxed) + 1;
        if n % 8 == 0 {
            rrkernel::sleep_ms(2);
        }
    }
}

#[rrkernel]
#[cortex_m_rt::entry]
fn main() {
    cortex_m_blackpill::keep_debug_alive_in_sleep();
    rtt_target::rtt_init_print!();
    rrkernel::log_with(|args| rprintln!("{}", args));
    let dp = pac::Peripherals::take().unwrap();
    let rcc = dp.RCC.freeze(Config::hsi().sysclk(16.MHz()));
    let sysclk = rcc.clocks.sysclk().to_Hz();
    configure(sysclk, Slice::Millis(1), 2048);
    rprintln!(
        "fpu: {} Hz, hard-float = {}",
        sysclk,
        cfg!(target_abi = "eabihf")
    );

    thread::spawn(|| fp_task(1));
    thread::spawn(|| fp_task(2));
    let group = thread::spawn_group(Parent::Root, Slice::Millis(3)).expect("spawn_group");
    thread::spawn_in(Parent::Group(group), Slice::Millis(2), || fp_task(3)).expect("spawn_in");
    thread::spawn_in(Parent::Group(group), Slice::Millis(2), || fp_task(4)).expect("spawn_in");
    thread::spawn(|| loop {
        INT_RUNS.fetch_add(1, Ordering::Relaxed);
        rrkernel::sleep_ms(1);
    });

    // Task 0 checks too: it runs on MSP, which is the path that has to reserve the space first.
    let start = rrkernel::now();
    while rrkernel::now().wrapping_sub(start) < RUN_MS {
        let bad = fpu_round(SEEDS[0]);
        if bad != 0 {
            CORRUPTED.fetch_add(bad, Ordering::Relaxed);
        }
        ROUNDS[0].fetch_add(1, Ordering::Relaxed);
    }

    let st = scheduler::stats();
    let corrupted = CORRUPTED.load(Ordering::Relaxed);
    let mut ok = corrupted == 0 && st.switches > 100;
    for (i, r) in ROUNDS.iter().enumerate() {
        let r = r.load(Ordering::Relaxed);
        rprintln!("task {}: {} rounds", i, r);
        if r < 10 {
            ok = false;
        }
    }
    rprintln!("integer task: {} runs", INT_RUNS.load(Ordering::Relaxed));
    rprintln!("corrupted    : {} (want 0)", corrupted);
    rprintln!("ticks        : {} switches {}", st.ticks, st.switches);
    if !cfg!(target_abi = "eabihf") {
        rprintln!("VERDICT : SKIP (soft-float build: rebuild with --target thumbv7em-none-eabihf)");
    } else {
        rprintln!("VERDICT : {}", if ok { "PASS" } else { "FAIL" });
    }
}
