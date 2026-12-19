# rrkernel

**A tiny real-time kernel for microcontrollers, written in Rust, where every task takes fair turns
on the CPU and every turn is timed to the exact clock cycle.**

- `no_std`, no heap allocator, no `unsafe` in your application code
- No priorities: every task gets its turn, so no task can ever be starved
- One hardware timer, counting real clock cycles, so timing does not drift
- Runs on ARM Cortex-M (tested on real boards), RISC-V 32 and ARM Cortex-A/R (tested in QEMU),
  and on Windows/Linux for development

```text
        ┌──────────┐      ┌──────────┐      ┌──────────┐      ┌──────────┐
  ───►  │  Task A  │ ───► │  Task B  │ ───► │  Task C  │ ───► │  Task D  │ ───┐
        └──────────┘      └──────────┘      └──────────┘      └──────────┘    │
              ▲                                                               │
              └───────────────────────────────────────────────────────────────┘
                  Everyone gets a turn of the same length, then passes it on.
```

---

## Contents

1. [The idea in 30 seconds](#1-the-idea-in-30-seconds)
2. [Your first program](#2-your-first-program)
3. [How it works, step by step](#3-how-it-works-step-by-step)
4. [Every situation, drawn out](#4-every-situation-drawn-out)
5. [Groups: a round robin inside a round robin](#5-groups-a-round-robin-inside-a-round-robin)
6. [Choosing your times](#6-choosing-your-times)
7. [Why no priorities?](#7-why-no-priorities)
8. [Measured on real hardware](#8-measured-on-real-hardware)
9. [Which chips it runs on](#9-which-chips-it-runs-on)
10. [Debugging tips](#10-debugging-tips)
11. [Try it](#11-try-it)

---

## 1. The idea in 30 seconds

Picture friends sharing **one game console**, with a kitchen timer:

```text
   🎮 one console (= the CPU)          ⏲️ a kitchen timer (= the hardware timer)

   Rules:
   1. Players sit in a circle.
   2. Each player plays until the timer rings, then passes the controller on.
   3. Someone who wants a break (sleeping) is skipped until the break is over.
   4. Nobody can refuse to pass the controller. The timer decides, not the player.
```

That is the whole kernel:

| Game              | rrkernel                                   |
|-------------------|--------------------------------------------|
| the console       | the CPU                                    |
| a player          | a **task** (a function running on its own) |
| the circle        | the **ring** of tasks                      |
| one turn          | a **slice** (for example 1 ms)             |
| the kitchen timer | the **tick**: a hardware timer interrupt   |
| taking a break    | `sleep`, or waiting for a lock or signal   |

Rule 4 matters most. A task that runs forever without stopping (a bug, or a busy loop) **still
loses the CPU when its turn ends**. That is what *preemptive* means.

---

## 2. Your first program

```rust
#![no_std]
#![no_main]

use rrkernel::rrkernel;
use rrkernel::{configure, thread, Slice};
use rtt_target::rprintln;

#[rrkernel]                 // turns `main` into task 0 and wires up the kernel
#[cortex_m_rt::entry]       // the normal Cortex-M entry point
fn main() {
    // Optional: an RTT terminal over the debug probe, set up like in any other app...
    rtt_target::rtt_init_print!();
    // ...and tell the kernel where to report panics and faults.
    rrkernel::log_with(|args| rprintln!("{}", args));

    //        CPU clock   one turn         stack per task
    configure(8_000_000, Slice::Millis(1), 1024);

    thread::spawn(|| loop { /* blink an LED */ });
    thread::spawn(|| loop { /* read a sensor */ });

    loop {
        rrkernel::sleep_secs(1); // main is a task too, and it can sleep
    }
}
```

What each line does:

```text
  configure(8_000_000, Slice::Millis(1), 1024)
            │          │                 │
            │          │                 └── each new task gets a 1024-byte stack
            │          └──────────────────── one turn = 1 ms = 8 000 clock cycles
            └─────────────────────────────── the CPU really runs at 8 MHz
                                             (the kernel cannot measure this itself, so be honest:
                                              all of its timing is built on this number)

  thread::spawn(f)   start `f` as a new task. It joins the ring and gets turns from now on.
```

`thread::spawn` takes a closure, just like `std::thread::spawn` on a PC.

---

## 3. How it works, step by step

### 3.1 The ring

Every task sits in a circle. The kernel keeps a pointer to "whose turn is it":

```text
                      ┌─────────┐
              ┌──────►│ task 0  │───────┐          ◄── "main" is task 0
              │       │ (main)  │       │
              │       └─────────┘       ▼
         ┌─────────┐               ┌─────────┐
         │ task 3  │               │ task 1  │  ◄── currently running
         │ (radio) │               │  (LED)  │
         └─────────┘               └─────────┘
              ▲       ┌─────────┐       │
              │       │ task 2  │       │
              └───────│(sensor) │◄──────┘
                      └─────────┘

   Turn order: 0 → 1 → 2 → 3 → 0 → 1 → 2 → 3 → ...   forever
```

### 3.2 The tick: the kernel's heartbeat

A hardware timer (on Cortex-M: `SysTick`) interrupts the CPU at a fixed rate. Every interrupt is
one **tick**. With `Slice::Millis(1)` that is one tick per millisecond.

```text
 time ──►  0ms      1ms      2ms      3ms      4ms      5ms      6ms
           │        │        │        │        │        │        │
  ticks:   ▼        ▼        ▼        ▼        ▼        ▼        ▼
           ┃ task 0 ┃ task 1 ┃ task 2 ┃ task 3 ┃ task 0 ┃ task 1 ┃ ...
           ┗━━━━━━━━┻━━━━━━━━┻━━━━━━━━┻━━━━━━━━┻━━━━━━━━┻━━━━━━━━┛
            exactly  exactly  exactly  ...
            8000     8000     8000
            cycles   cycles   cycles
```

The timer **free-runs**: it is never restarted or paused, whatever the tasks do. Tick number N
lands exactly N × 8000 cycles after start, so time never drifts. If you know the slice, you can
work out the whole timeline in advance.

### 3.3 What happens at the end of a turn

When a tick arrives and the running task's turn is over, two interrupts work together:

```mermaid
sequenceDiagram
    participant T1 as Task 1 (running)
    participant ST as SysTick interrupt<br/>(the timer)
    participant PS as PendSV interrupt<br/>(the switcher)
    participant K as Kernel scheduler
    participant T2 as Task 2

    Note over T1: running its 1 ms turn...
    ST->>ST: tick! count it, wake any<br/>sleepers whose time has come
    ST->>PS: "turn is over: switch, please"
    PS->>T1: save Task 1's registers<br/>onto Task 1's own stack
    PS->>K: who is next?
    K-->>PS: Task 2 (skips anyone asleep)
    PS->>T2: load Task 2's registers<br/>from Task 2's stack
    Note over T2: Task 2 continues exactly where it stopped last time
```

The same thing, as a picture of memory:

```text
   BEFORE the switch                             AFTER the switch

   CPU registers: [ Task 1's values ]            CPU registers: [ Task 2's values ]

   Task 1 stack       Task 2 stack               Task 1 stack       Task 2 stack
   ┌──────────┐       ┌──────────┐               ┌──────────┐       ┌──────────┐
   │   ...    │       │   ...    │               │   ...    │       │   ...    │
   │          │       │ saved    │               │ saved    │       │          │
   │          │       │ regs of  │ ──restored──► │ regs of  │       │          │
   │          │       │ Task 2   │               │ Task 1   │ ◄──saved──
   └──────────┘       └──────────┘               └──────────┘       └──────────┘
```

Every task has its own stack. The registers of a task that is not running are kept on its own
stack, so a switch costs a few hundred clock cycles (measured numbers are in
[section 8](#8-measured-on-real-hardware)).

### 3.4 The life of a task

```mermaid
stateDiagram-v2
    [*] --> Ready: thread::spawn
    Ready --> Running: its turn comes
    Running --> Ready: turn is over (tick)
    Running --> Sleeping: sleep_ms / sleep_until
    Sleeping --> Ready: the wake-up tick arrives
    Running --> Blocked: waits for a Mutex / Signal / WaitQueue
    Blocked --> Ready: lock freed / signal set / timeout
    Running --> Finished: the function returns
    Finished --> [*]: stack memory is given back
```

| State    | Takes turns?                    | Uses CPU?      |
|----------|---------------------------------|----------------|
| Ready    | yes, waiting in the ring        | no (not yet)   |
| Running  | it **has** the turn             | yes            |
| Sleeping | skipped                         | **zero**       |
| Blocked  | skipped                         | **zero**       |
| Finished | removed, its stack memory freed | none           |

Sleeping and blocked tasks cost no CPU time. They do not spin and they do not poll.

---

## 4. Every situation, drawn out

Each picture is a timeline. One box is one tick (1 ms here).

### Situation A: everybody is busy

Three tasks that always have work. They rotate fairly and each gets exactly 1/3 of the CPU.

```text
 tick:   1     2     3     4     5     6     7     8     9
       ┌─────┬─────┬─────┬─────┬─────┬─────┬─────┬─────┬─────┐
       │  A  │  B  │  C  │  A  │  B  │  C  │  A  │  B  │  C  │
       └─────┴─────┴─────┴─────┴─────┴─────┴─────┴─────┴─────┘
         share: A 33%, B 33%, C 33%
```

### Situation B: a task that never stops (a "CPU hog")

Task H is stuck in `loop {}` and never gives anything back. **It doesn't matter.** The timer takes
the CPU away from it at the end of every turn.

```text
 tick:   1     2     3     4     5     6     7     8
       ┌─────┬─────┬─────┬─────┬─────┬─────┬─────┬─────┐
       │  H  │  A  │  H  │  A  │  H  │  A  │  H  │  A  │
       └─────┴─────┴─────┴─────┴─────┴─────┴─────┴─────┘
          ▲     ▲
          │     └── A still runs, every second tick, guaranteed
          └──────── H is cut off by the timer: it never gets a longer turn
```

### Situation C: a task goes to sleep

Task B calls `sleep_ms(3)`. It drops out of the ring and costs nothing until it wakes, and the
others share the CPU meanwhile.

```text
 tick:   1     2     3     4     5     6     7     8
       ┌─────┬─────┬─────┬─────┬─────┬─────┬─────┬─────┐
       │  A  │  B  │  C  │  A  │  C  │  A  │  B  │  C  │
       └─────┴──┬──┴─────┴─────┴─────┴─────┴──▲──┴─────┘
                │   B is asleep: skipped      │
                └─ sleep_ms(3) ───────────────┘  wakes on tick 6, ready again
```

### Situation D: a task finishes its work early

If a task sleeps or waits **in the middle** of a turn, the next task starts right away and does not
wait for the next tick. The tick grid itself never moves, so the next task's first tick is a
little shorter.

```text
 time:  0ms             1ms              2ms              3ms
         │               │                │                │   ◄── tick grid never moves
         ├────────┬──────┼────────────────┼────────────────┤
         │   A    │  B   │       B        │       C        │
         └────────┴──────┴────────────────┴────────────────┘
                  ▲
                  └── A calls sleep() at 0.6 ms: B starts at once and gets the rest of this
                      tick, then its own full ticks. No CPU time is wasted.
```

### Situation E: nobody has anything to do (idle)

When every task is asleep or waiting, the CPU **stops** in a low-power wait (`wfi`) until the
next interrupt. Nothing burns power spinning.

```text
 tick:   1     2     3     4     5     6     7
       ┌─────┬─────┬─────┬─────┬─────┬─────┬─────┐
       │  A  │ zzz │ zzz │ zzz │  B  │ zzz │  A  │      zzz = CPU halted in `wfi`
       └─────┴─────┴─────┴─────┴─────┴─────┴─────┘      (very low power)
```

> **With a debugger attached** the kernel spins instead of halting. See
> [section 10](#10-debugging-tips) for why: on real STM32 boards the probe cannot read memory
> while the CPU sits in `wfi`.

### Situation F: two tasks want the same thing (a Mutex)

Task A holds a lock. Task B asks for it, and instead of spinning, **B sleeps** until A lets go.

```text
 tick:   1           2           3           4           5
       ┌───────────┬───────────┬───────────┬───────────┬───────────┐
       │ A         │ B         │ A         │ B         │ A         │
       │ lock() ✔  │ lock() ✗  │ ...unlock │ lock() ✔  │           │
       │ (got it)  │ →blocked  │ → wakes B │ (got it)  │           │
       └───────────┴─────┬─────┴───────────┴───────────┴───────────┘
                         └── B leaves its turn at once; the rest of tick 2 goes to the next task
```

```rust
use rrkernel::{Mutex, LockId};

static COUNTER: Mutex<u32> = Mutex::with_id(LockId::new(1), 0);

if let Ok(mut n) = COUNTER.lock() {   // sleeps (uses no CPU) until the lock is free
    *n += 1;
}                                      // unlocked here, and a waiting task is woken
```

### Situation G: an interrupt wakes a task (a Signal)

A button interrupt fires. It sets a `Signal`, and the task waiting on it becomes ready and runs on
its next turn.

```mermaid
sequenceDiagram
    participant BTN as Button interrupt
    participant S as Signal
    participant T as Task "handle_button"
    T->>S: wait(None)  (sleeps, uses no CPU)
    Note over T: ...asleep for as long as it takes...
    BTN->>S: set()     (safe to call from an interrupt)
    S->>T: wake up
    Note over T: runs on its next turn in the ring
```

### Situation H: a task finishes

When a task's function returns, the task is removed and its stack memory goes back to the pool,
so a new task can use it.

```text
   ring before:   A → B → C → A ...        B's function returns
   ring after:    A → C → A ...            B's 1 KB stack is free again for the next spawn
```

### Situation I: a new task is started while others run

```text
   ring before:   A → B → A → B ...
   thread::spawn(C)
   ring after:    A → B → C → A → B → C ...   C gets its first turn within one lap
```

### Situation J: doing something every 100 ms, with no drift

There are two ways to wait, and the difference matters for periodic work:

```text
  ✗ sleep_ms(100) in a loop: every bit of work time adds up

     work │ sleep 100 │ work │ sleep 100 │ work │ ...
     0    5          105   110         210   215       ◄── starts drift later every lap

  ✔ absolute deadlines: wake at 100, 200, 300, ... whatever the work took

     work │ sleep until 100 │ work │ sleep until 200 │ work │ ...
     0    5                100   105              200   205     ◄── never drifts
```

```rust
let period = rrkernel::Duration::from_millis(100);
let mut next = rrkernel::deadline_after(period);
loop {
    rrkernel::sleep_until(next);          // wake at exactly 100, 200, 300 ms...
    do_the_work();
    next = rrkernel::deadline_add(next, period);
}
```

### Situation K: how late can a task be? (the worst case)

When a task wakes up, it may have to wait for the tasks ahead of it in the ring. The worst case is
easy to work out: **the sum of the other ready tasks' turns.**

```text
   4 tasks, 1 ms turns. Task D wakes right after its turn went by:

   ┌─────┬─────┬─────┬─────┐
   │  A  │  B  │  C  │  D  │     worst case wait for D = 3 × 1 ms = 3 ms
   └─────┴─────┴─────┴─────┘
     ▲ D wakes here

   Rule:  worst wait  =  (number of other ready tasks) × slice
```

This is real output from the Blue Pill. When three tasks wake on the **same** tick, they take their
turns one after another:

```text
   [C] print 1 at t=501 ms (deadline 501), late by 0 ms     ◄── first in line
   [B] print 2 at t=502 ms (deadline 501), late by 1 ms     ◄── waited one turn
   [A] print 5 at t=503 ms (deadline 501), late by 2 ms     ◄── waited two turns
```

Exactly what the rule predicts, and the same every time.

---

## 5. Groups: a round robin inside a round robin

### 5.1 Why?

Sometimes one part of your system should get a fixed share of time, and split it **internally**
between its own jobs. For example: "the control loop gets 2 ms per round, shared between the
sensor reading and the filter".

A **group** is a slot in the ring that holds its own little ring:

```text
                         the main ring
        ┌──────────┐     ┌──────────────────────────────┐     ┌───────────┐
  ───►  │   main   │ ──► │  control  (a group, 2 ms)    │ ──► │ telemetry │ ──┐
        │   1 ms   │     │  ┌────────┐     ┌─────────┐  │     │   1 ms    │   │
        └──────────┘     │  │ sensor │ ──► │ filter  │  │     └───────────┘   │
              ▲          │  │  1 ms  │ ◄── │  1 ms   │  │                     │
              │          │  └────────┘     └─────────┘  │                     │
              │          └──────────────────────────────┘                     │
              └───────────────────────────────────────────────────────────────┘
```

```rust
use rrkernel::thread::{self, Parent};
use rrkernel::Slice;

let control = thread::spawn_group(Parent::Root, Slice::Millis(2))?;      // a 2 ms slot

thread::spawn_in(Parent::Group(control), Slice::Millis(1), read_sensor)?; // 1 ms of it
thread::spawn_in(Parent::Group(control), Slice::Millis(1), run_filter)?;  // 1 ms of it

thread::spawn(telemetry);   // a normal task, unchanged
```

A group is **not** a task: it has no stack and no code. It is one small control block that hands
out its time. Plain `thread::spawn` still works exactly as before.

### 5.2 The timeline

```text
 tick:   1      2      3      4      5      6      7      8
       ┌──────┬─────────────┬──────┬──────┬─────────────┬──────┬───
       │ main │   control   │ tele │ main │   control   │ tele │ ...
       │      │ sensor│filt │      │      │ sensor│filt │      │
       └──────┴───────┴─────┴──────┴──────┴───────┴─────┴──────┴───
         1 ms     2 ms        1 ms   1 ms      2 ms       1 ms
```

### 5.3 When the children need LESS than the slot

The group gets 2 ms, but its children only add up to 1.5 ms. The group **starts another lap** until
its 2 ms are used up, so no time is wasted.

```text
  group slot = 2 ms (4 ticks of 0.5 ms), children: th1 = 1 ms, th2 = 0.5 ms

  ┌──────────── group's 2 ms ────────────┐
  │  th1   th1  │  th2  │  th1 ...       │
  │ (1 ms full) │(0.5ms)│ (2nd lap)      │
  └─────────────┴───────┴────────────────┘
```

### 5.4 When the children need MORE than the slot (cut and resume)

The group gets 3 ms but its children want 1.5 + 2 + 4 = 7.5 ms. The slot ends **in the middle of a
child**. That child is **not** restarted: next time, it gets exactly the time it had left.

```text
  group slot = 3 ms, children: th1 = 1.5 ms, th2 = 2 ms, th3 = 4 ms

  slot 1:  │ th1 1.5 ms │ th2 1.5 ms ✂│
  slot 2:               │ th2 0.5 ms │ th3 2.5 ms ✂│
  slot 3:                            │ th3 1.5 ms │ th1 1.5 ms │
                ✂ = cut here, the rest is saved and comes first next time
```

Each line starts where the line before it stopped. Nobody is skipped, and nobody is served twice
before the others.

### 5.5 What a child sees

Inside a group, the gaps when *other* parts of the ring were running are invisible. From the
child's point of view, its group's time is one continuous timeline:

```text
  real time:     ███ group ███ ░░ others ░░ ███ group ███ ░░ others ░░ ███ group ███
  child's view:  ███████████████████████████████████████████████  (one smooth line)
```

So you can write the inside of a group as if it owned the CPU.

One deliberate exception: **sleep is real time.** `sleep_ms(5)` inside a group wakes after 5 real
milliseconds, however often the group ran meanwhile.

A child that sleeps, blocks or calls `yield_now()` hands the rest of its turn to the next child, and
the group keeps its slot. The slot only ends early when no child is ready at all. The group then
hands the CPU back and gets a full slot on its next visit.

### 5.6 Groups inside groups

A group is just "another member" to the ring above it, so groups nest to any depth:

```mermaid
graph TD
    ROOT["main ring"] --> MAIN["main · 1 ms"]
    ROOT --> CTRL["control · group · 4 ms"]
    ROOT --> TEL["telemetry · 1 ms"]
    CTRL --> SENS["read_sensor · 1 ms"]
    CTRL --> FILT["filters · group · 3 ms"]
    FILT --> LP["low_pass · 2 ms"]
    FILT --> NOTCH["notch · 1 ms"]
```

```rust
let control = thread::spawn_group(Parent::Root, Slice::Millis(4))?;
thread::spawn_in(Parent::Group(control), Slice::Millis(1), read_sensor)?;

let filters = thread::spawn_group(Parent::Group(control), Slice::Millis(3))?;
thread::spawn_in(Parent::Group(filters), Slice::Millis(2), low_pass)?;
thread::spawn_in(Parent::Group(filters), Slice::Millis(1), notch)?;
```

Each extra level costs one small control block and no stack, and each level only ever sees the
level directly below it.

---

## 6. Choosing your times

**Every time you ask for must be a whole number of ticks.** The tick is the slice you gave to
`configure`.

```text
  configure(..., Slice::Millis(1), ...)      tick = 1 ms
     ✔ 1 ms, 2 ms, 3 ms ...
     ✗ 0.5 ms  → refused with an error that shows the numbers (never silently rounded)

  configure(..., Slice::Micros(500), ...)    tick = 0.5 ms
     ✔ 0.5 ms, 1 ms, 1.5 ms, 2 ms ...
```

Smaller ticks give finer control but cost more switching overhead. 1 ms is a good default; go down
to 0.5 ms or below only if you need it.

**Accuracy is only as good as your clock.** The kernel counts real clock cycles exactly, but if the
clock itself is off, time is off by the same amount:

```text
  clock source                 typical accuracy     1 hour of sleep is off by
  ──────────────────────────   ──────────────────   ─────────────────────────
  internal RC oscillator       ±1% (up to ±3%)      up to ~2 minutes
  external crystal (HSE)       ±0.002%              under 0.1 seconds
```

On the Black Pill we measured the internal oscillator running **2.5% slow** (15.60 MHz instead of
16 MHz) while the kernel produced exactly 16 000 cycles per tick. If wall-clock time matters, run
from a crystal.

---

## 7. Why no priorities?

Most embedded kernels (FreeRTOS, Zephyr, RTIC, Embassy) use **priorities**: the most important
ready task always runs first. That works well until a low-priority task gets **starved**:

```text
  PRIORITY SCHEDULING                         ROUND ROBIN (rrkernel)

  High  ████████████████████████████          A  ██░░██░░██░░██░░██░░██░░
  Mid   ░░░░████░░░░░░████░░░░░░████          B  ░░██░░██░░██░░██░░██░░██
  Low   ░░░░░░░░░░░░░░░░░░░░░░░░░░░░ ◄─ never runs!
                                              every task runs, every lap
```

| Question                           | Priorities                       | rrkernel                         |
|------------------------------------|----------------------------------|----------------------------------|
| Can a task be starved forever?     | yes, by higher priorities        | **no, never**                    |
| Worst-case wait for a task         | depends on the whole system      | **(other ready tasks) × slice**  |
| A buggy task stuck in `loop {}`    | blocks everything below it       | **only uses its own turns**      |
| Settings you have to tune          | priorities, often per task       | **one: the slice length**        |
| Best for                           | "this must win, always"          | **"everyone on time, fairly"**   |

Need one job to get more CPU? Give it a longer slice, or put it in a group with a bigger slot. It
gets more time without ever locking anyone else out.

---

## 8. Measured on real hardware

All numbers come from the example programs in `examples/`, run on real boards with an ST-Link V2.

**Blue Pill: STM32F103C8, ARM Cortex-M3 @ 8 MHz, 1 ms tick**

| What was measured                                   | Result                               |
|-----------------------------------------------------|--------------------------------------|
| 3 periodic tasks + 1 task spinning forever          | 0 ms late (2 ms when 3 wake together, see Situation K) |
| A 100-second sleep, with a CPU hog running          | woke at 100 001 ms, **0 ms late**    |
| Context switch, typical / worst                     | 116 / 367 cycles (15 µs / 46 µs)     |
| 600 sleeps, 1800 tasks started and finished         | 0 early wakes, 0 ticks late          |
| Group of 2 ms over children of 1 ms and 0.5 ms      | exactly 2 : 1 (32 vs 16 ticks)       |
| Nested groups, 5 tasks, 3 seconds                   | 300 turns each, 0 ms late            |

**Black Pill: STM32F401CD, ARM Cortex-M4 @ 16 MHz, 1 ms tick**

| What was measured                                   | Result                               |
|-----------------------------------------------------|--------------------------------------|
| Cycles per tick, measured over 60 s                 | **16 000.4** (asked for 16 000)      |
| Context switch, worst                               | 263 cycles (16 µs)                   |
| Nested groups + LED task, 3 seconds                 | 299 turns each, 0 early wakes        |
| Group sharing (2:1 and cut-and-resume)              | pass                                 |

Every test passes in both debug and release builds. Flash size of the examples is about 36–40 KB,
most of it the RTT terminal and text formatting rather than the kernel.

---

## 9. Which chips it runs on

```text
  ████ tested on real boards    ▓▓▓▓ tested in QEMU    ░░░░ written, not working yet
```

| Status | Family                                   | Examples                                                    |
|--------|------------------------------------------|-------------------------------------------------------------|
| ████   | **ARM Cortex-M3 / M4**                   | STM32F103 (Blue Pill), STM32F401 (Black Pill)               |
| ████*  | ARM Cortex-M3 / M4 / M7 / M33, any vendor | STM32 F1–F7/L4/G4/H7/U5, nRF52/53, NXP LPC & i.MX RT, SAM D5x |
| ████*  | ARM Cortex-M0 / M0+                      | RP2040, STM32F0/G0/L0, SAMD21 (no cycle counter, no `Mutex`) |
| ▓▓▓▓   | RISC-V 32-bit (`rv32imac` / `imc`)       | needs a standard CLINT timer (FE310, GD32VF103)             |
| ▓▓▓▓   | ARM Cortex-A / Cortex-R, 32-bit (ARMv7)  | needs the ARM generic timer and a GICv2                     |
| ░░░░   | Xtensa (ESP32)                           | the port exists, but its context switch is not working yet  |
| —      | Windows / Linux                          | for development and tests; timing depends on the OS         |
| ✗      | AVR, AArch64, 64-bit RISC-V              | not supported (compile error explains why)                  |

\* Same port and same hardware parts (SysTick and PendSV exist on every Cortex-M), so expected to
work, but not yet run on those exact chips. Only the memory map (`memory.x`) and the clock change
per chip.

**FPU.** Hard-float targets (`thumbv7em-none-eabihf`, `thumbv8m.main-none-eabihf`) save each task's
FPU registers on every switch, so tasks can use `f32`/`f64` freely. This is checked by
`examples/cortex-m-blackpill/src/bin/fpu.rs` (tested in QEMU on a Cortex-M4F, not yet on a board).

---

## 10. Debugging tips

**RTT output.** The examples print over the debug probe with RTT:

```bash
cd examples/cortex-m-bluepill
cargo run --release --bin nested      # flashes, runs, and shows the output
```

**Why the idle loop spins under a debugger.** On real STM32 boards (both a Blue Pill and a Black
Pill), while the CPU sits in `wfi` the probe's memory reads come back as zeros, even with the
"debug in sleep" bits set. probe-rs then can't find the RTT buffer, and the terminal stays silent.
So the kernel checks whether a debugger is attached:

```mermaid
graph LR
    I["nothing to run"] --> Q{"debugger attached?<br/>(DHCSR.C_DEBUGEN)"}
    Q -- no --> W["wfi: CPU halts,<br/>lowest power"]
    Q -- yes --> S["spin: probe can<br/>read memory"]
```

A board that has not seen a probe since power-on sleeps normally. To measure real sleep current,
unplug the probe and power-cycle the board.

**GDB.** `probe-rs gdb --chip <your chip>` with `arm-none-eabi-gdb` gives you breakpoints,
backtraces, registers and memory. Watchpoints are not supported by probe-rs's GDB server, and
single-stepping is unreliable because the tick interrupt fires between steps: use breakpoints.

**Panics and faults** are reported through whatever you passed to `rrkernel::log_with`. With no
sink set they go into a RAM buffer you can read with a debugger.

---

## 11. Try it

```bash
# On your PC: the test suite and a demo
cargo test --features std
cargo run --example roundrobin_demo --features std --release

# On a Blue Pill (STM32F103) with an ST-Link
rustup target add thumbv7m-none-eabi
cd examples/cortex-m-bluepill
cargo run --release

# On a Black Pill (STM32F401) with an ST-Link
rustup target add thumbv7em-none-eabi
cd examples/cortex-m-blackpill
cargo run --release
```

More detail: [`docs/DESIGN.md`](docs/DESIGN.md) (how it is built),
[`docs/NESTED_SCHEDULING.md`](docs/NESTED_SCHEDULING.md) (groups in depth),
[`docs/PORTING.md`](docs/PORTING.md) (adding a new chip).

## License

MIT. Use it wherever. PRs welcome, especially if you can run it on hardware not listed above.
