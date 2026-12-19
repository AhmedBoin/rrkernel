# rrkernel

rrkernel is a small preemptive kernel for microcontrollers, written in Rust. It runs your threads in a fixed round robin order from one hardware timer, so you always know which thread runs at which tick, and every tick is exact to the clock cycle.

It is `no_std` and needs no heap. It runs on ARM Cortex-M (tested on a Blue Pill and a Black Pill), on 32 bit RISC-V and ARM Cortex-A/R (tested in QEMU), and on Windows or Linux for development.

[![Preview of the rrkernel video](docs/animation/preview.gif)](https://ahmedboin.github.io/rrkernel/animation/)

The preview shows a group thread whose time slots join into one timeline of its own. Click it to open the [full video](https://ahmedboin.github.io/rrkernel/animation/) (4:34) in a player where you can pause, go back and forward, slow it down and jump between chapters. It walks through threads taking turns, adding threads while they run, groups, groups inside groups, sleep, idle, `yield_now` and the Cortex-M context switch. Every timeline in it is computed by a JavaScript copy of the scheduler. The source and an MP4 copy are in [docs/animation](docs/animation).

## How it works

A hardware timer fires at a fixed rate, for example once every millisecond. Each interrupt is one tick. A task switch never stops or reloads the timer, so tick N always arrives exactly N ticks after start and the timing never drifts.

Your threads sit in a ring. Each one has a slice, which is a whole number of ticks. A thread runs until its slice is used up, then the next thread in the ring takes over. The order and the slices are fixed, so you can work out the whole timeline before the code even runs.

A thread that sleeps, waits for a lock or calls `yield_now` hands over the rest of its turn at once. The next thread starts right away, and its first tick is a little shorter because the tick grid does not move. When nothing can run, the CPU waits in `wfi` until the next interrupt.

You can start a new thread at any time. It goes into the ring right after the current position, so it runs as soon as the current turn ends.

There are no priorities. Every thread gets its turn on every lap, so nothing can starve, and a thread stuck in an endless loop only burns its own slice. The longest a ready thread can wait is the sum of the slices of the other ready threads. If a job needs more CPU, give it a longer slice.

## Groups

A group is a slot in the ring with its own ring inside. When the group's turn comes, its children share that time, again in round robin.

The slots of a group are joined end to end. The children never see where one slot ended and the next one began, because for them it is one continuous timeline. A child that is cut off at the end of a slot is not restarted. It carries on in the next slot with exactly the time it had left.

Take a group with a 10 ms slot and three children of 3, 5 and 4 ms:

```text
slot 1:  3 of A, 5 of B, 2 of C
slot 2:  the other 2 of C, 3 of A, 5 of B
slot 3:  4 of C, 3 of A, 3 of B
```

When the children need less than the slot, the group starts another lap inside the same slot. Children of 2 and 3 ms in an 8 ms slot run like this:

```text
slot 1:  2 of A, 3 of B, 2 of A, 1 of B
slot 2:  the other 2 of B, 2 of A, 3 of B, 1 of A
```

A group has no stack and no code, only a small control block. Groups can go inside groups as deep as you like, and you can add threads or whole groups anywhere while everything runs.

```rust
use rrkernel::thread::{self, Parent};
use rrkernel::Slice;

let control = thread::spawn_group(Parent::Root, Slice::Millis(4))?;
thread::spawn_in(Parent::Group(control), Slice::Millis(1), read_sensor)?;

let filters = thread::spawn_group(Parent::Group(control), Slice::Millis(3))?;
thread::spawn_in(Parent::Group(filters), Slice::Millis(2), low_pass)?;
thread::spawn_in(Parent::Group(filters), Slice::Millis(1), notch)?;
```

Sleep always counts real time. `sleep_ms(5)` inside a group wakes after 5 real milliseconds, however often the group ran in between.

## A first program

```rust
#![no_std]
#![no_main]

use rrkernel::rrkernel;
use rrkernel::{configure, thread, Slice};

#[rrkernel]
#[cortex_m_rt::entry]
fn main() {
    // CPU clock in Hz, tick length, stack size of each new thread
    configure(8_000_000, Slice::Millis(1), 1024);

    thread::spawn(|| loop { /* blink an LED */ });
    thread::spawn(|| loop { /* read a sensor */ });

    loop {
        rrkernel::sleep_secs(1);
    }
}
```

`#[rrkernel]` turns `main` into thread 0. `configure` needs the real CPU clock, because all the timing is built on that number. `thread::spawn` works like `std::thread::spawn`.

## Getting the timing right

Every time you ask for has to be a whole number of ticks. With a 1 ms tick you can use 1, 2 or 3 ms but not 0.5 ms, and that is refused with an error rather than rounded. A smaller tick gives finer control but costs more switching, so 1 ms is a good place to start.

The kernel counts clock cycles exactly, but it can only be as accurate as the clock. An internal RC oscillator can be off by 1 to 3 percent, and the one on my Black Pill ran 2.5 percent slow. Use a crystal if wall clock time matters.

For periodic work, sleep until an absolute deadline instead of sleeping for a fixed time, so the time spent working does not add up:

```rust
let period = rrkernel::Duration::from_millis(100);
let mut next = rrkernel::deadline_after(period);
loop {
    rrkernel::sleep_until(next);
    do_the_work();
    next = rrkernel::deadline_add(next, period);
}
```

`Mutex` and `Signal` let threads share data and wait for events. A waiting thread leaves the ring and uses no CPU, and `Signal::set` is safe to call from an interrupt.

## Hardware

I tested it on a Blue Pill (STM32F103, Cortex-M3) and a Black Pill (STM32F401, Cortex-M4). On the Blue Pill at 8 MHz with a 1 ms tick, a 100 second sleep with a busy thread running next to it woke 0 ms late, and a context switch usually took 116 cycles and 367 at worst. On the Black Pill at 16 MHz, one tick measured over 60 seconds came out at 16 000.4 cycles for 16 000 asked.

Any Cortex-M from M0 to M33 should behave the same, since they all have SysTick and PendSV. Only `memory.x` and the clock change from chip to chip. On hard float targets the FPU registers of each thread are saved as well.

The 32 bit RISC-V port (with a CLINT timer) and the Cortex-A/R port (ARMv7 with the generic timer and a GICv2) pass their tests in QEMU. There is an ESP32 port, but its context switch does not work yet. On Windows and Linux it is there for development and tests, and the timing depends on the OS.

## Debugging

The examples print over RTT through the debug probe. On STM32 boards the probe reads only zeros while the CPU sleeps in `wfi`, so when a debugger is attached the idle loop spins instead. Unplug the probe and power cycle the board before you measure sleep current.

Panics and faults go to whatever function you pass to `rrkernel::log_with`. With `probe-rs gdb`, use breakpoints instead of single stepping, because the tick interrupt fires between steps.

## Running it

```bash
# on your PC
cargo test --features std
cargo run --example roundrobin_demo --features std --release

# on a Blue Pill with an ST-Link
rustup target add thumbv7m-none-eabi
cd examples/cortex-m-bluepill
cargo run --release
```

For the Black Pill, use the `thumbv7em-none-eabi` target and `examples/cortex-m-blackpill`.

There is more detail in [DESIGN.md](docs/DESIGN.md), [NESTED_SCHEDULING.md](docs/NESTED_SCHEDULING.md) and [PORTING.md](docs/PORTING.md).

## License

MIT. Pull requests are welcome, especially from anyone who can try it on other boards.
