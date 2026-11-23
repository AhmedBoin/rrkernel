//! Board support shared by every binary in this example (STM32F103).

#![no_std]

/// Keep the debug probe able to read RAM while the core sleeps.
///
/// When no task is runnable the kernel idles in `wfi`, which on STM32 is Sleep mode. Unless
/// `DBGMCU_CR.DBG_SLEEP` is set, the clock the debug port uses to reach RAM is gated in Sleep, so
/// probe-rs can neither find the RTT control block nor read its buffer: the terminal shows nothing,
/// not even lines printed long before the first sleep. Which binaries went silent was decided by
/// whether some task was always runnable (never idle, never `wfi`), not by the kernel.
///
/// `DBGMCU_CR` is not reset by a system reset, which is why a firmware that once set it (or a probe
/// that did) can make the next, unrelated image appear to work.
///
/// On the board this was tested with (STM32F103C8 + ST-Link V2) this bit alone was **not**
/// enough: with `DBG_SLEEP` set, RAM reads during `wfi` still came back as zeros at random. The
/// kernel therefore skips `wfi` while a debugger is attached (see `rrkernel_idle_wait`).
///
/// Call it first thing in `main`. It is debug plumbing: a board with no probe attached can leave it
/// out and save the small extra Sleep current it costs.
pub fn keep_debug_alive_in_sleep() {
    const DBGMCU_CR: *mut u32 = 0xE004_2004 as *mut u32;
    // DBG_SLEEP | DBG_STOP | DBG_STANDBY
    unsafe { DBGMCU_CR.write_volatile(DBGMCU_CR.read_volatile() | 0b111) };
}
