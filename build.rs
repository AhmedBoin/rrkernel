//! Build script: tell the kernel which ARM profile it is being compiled for.
//!
//! The Cortex-M port (SysTick + PendSV) and the ARM A/R port (generic timer + GIC) are both
//! `target_arch = "arm"`, so something else has to choose between them. That used to be
//! `cfg(target_feature = "mclass")`, but `mclass` is an *unstable* target feature, and stable
//! rustc stopped exposing unstable target features to `cfg` (measured on 1.100.1: `mclass`,
//! `thumb2` and `v7` all read as false for `thumbv7m-none-eabi`). Every Cortex-M build on stable
//! then compiled the A/R port and failed in the assembler (`srsdb`, `cps #19`, `rfeia` are not
//! M-profile instructions) - which is what CI had been reporting.
//!
//! The target name is the stable signal, and it is what the `cortex-m` crate uses too: every
//! M-profile target is `thumbv6m`, `thumbv7m`, `thumbv7em` or `thumbv8m.*`. A custom target spec,
//! or a nightly toolchain that still reports `mclass`, is honoured through the feature list.
//!
//! RISC-V has the same problem with its floating-point extensions: on stable 1.100.1,
//! `riscv32imafc-unknown-none-elf` reports no `target_feature = "f"`, yet the compiler does use
//! `f0`-`f31` there, so the trap entry must save them. The ISA string in the target name is the
//! stable signal again (`imafc` has F; `g` stands for `imafd`), and the feature list is honoured
//! as above. `rrkernel_riscv_f` makes the trap frame carry the FP state; `rrkernel_riscv_d` is a
//! compile error in the port, because its frame holds 32-bit FP registers only.
//!
//! `rrkernel_fpv5` marks the ARMv8-M Mainline targets, whose FPU is FPv5 rather than the FPv4 of
//! ARMv7E-M. The hard-float `PendSV` names its FPU in an `.fpu` directive, and that has to match
//! what the compiler declares or the object's build attributes change.

use std::env;

fn main() {
    println!("cargo::rustc-check-cfg=cfg(rrkernel_mclass)");
    println!("cargo::rustc-check-cfg=cfg(rrkernel_riscv_f)");
    println!("cargo::rustc-check-cfg=cfg(rrkernel_riscv_d)");
    println!("cargo::rustc-check-cfg=cfg(rrkernel_fpv5)");
    println!("cargo::rerun-if-changed=build.rs");

    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    let target = env::var("TARGET").unwrap_or_default();
    let features = env::var("CARGO_CFG_TARGET_FEATURE").unwrap_or_default();
    if arch == "riscv32" {
        let isa = target
            .strip_prefix("riscv32")
            .and_then(|rest| rest.split('-').next())
            .unwrap_or("");
        let has = |ext: &str| {
            isa.contains(ext) || isa.contains('g') || features.split(',').any(|f| f == ext)
        };
        if has("f") || has("d") {
            println!("cargo::rustc-cfg=rrkernel_riscv_f");
        }
        if has("d") {
            println!("cargo::rustc-cfg=rrkernel_riscv_d");
        }
        return;
    }
    if arch != "arm" {
        return;
    }
    let m_profile_name = ["thumbv6m", "thumbv7m", "thumbv7em", "thumbv8m"]
        .iter()
        .any(|p| target.starts_with(p));
    let m_profile_feature = features.split(',').any(|f| f == "mclass");
    if m_profile_name || m_profile_feature {
        println!("cargo::rustc-cfg=rrkernel_mclass");
    }
    if target.starts_with("thumbv8m") {
        println!("cargo::rustc-cfg=rrkernel_fpv5");
    }
}
