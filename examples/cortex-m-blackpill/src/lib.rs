//! Board support shared by every binary in this example (STM32F401).

#![no_std]

/// Keep the debug probe able to read RAM while the core sleeps.
///
/// When no task is runnable the kernel idles in `wfi`, which on STM32 is Sleep mode. Unless
/// `DBGMCU_CR.DBG_SLEEP` is set, the clock the debug port uses to reach RAM is gated in Sleep, so
/// probe-rs can neither find the RTT control block nor read its buffer: the terminal shows nothing,
/// not even lines printed long before the first sleep. Which binaries went silent was decided by
/// whether some task was always runnable (never idle, never `wfi`), not by the kernel.
///
/// On the F4 that is not quite enough: the AHB bus matrix may still idle in Sleep when no master
/// other than the core is clocked, and the debug port's RAM reads stall the same way. Clocking DMA1
/// keeps it awake; the DMA itself is never used.
///
/// Call it first thing in `main`. It is debug plumbing: a board with no probe attached can leave it
/// out and save the small extra Sleep current it costs.
pub fn keep_debug_alive_in_sleep() {
    const DBGMCU_CR: *mut u32 = 0xE004_2004 as *mut u32;
    const RCC_AHB1ENR: *mut u32 = 0x4002_3830 as *mut u32;
    unsafe {
        // DBG_SLEEP | DBG_STOP | DBG_STANDBY
        DBGMCU_CR.write_volatile(DBGMCU_CR.read_volatile() | 0b111);
        // DMA1EN
        RCC_AHB1ENR.write_volatile(RCC_AHB1ENR.read_volatile() | (1 << 21));
    }
}
