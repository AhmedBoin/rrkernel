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

use std::env;

fn main() {
    println!("cargo::rustc-check-cfg=cfg(rrkernel_mclass)");
    println!("cargo::rerun-if-changed=build.rs");

    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    if arch != "arm" {
        return;
    }
    let target = env::var("TARGET").unwrap_or_default();
    let features = env::var("CARGO_CFG_TARGET_FEATURE").unwrap_or_default();
    let m_profile_name = ["thumbv6m", "thumbv7m", "thumbv7em", "thumbv8m"]
        .iter()
        .any(|p| target.starts_with(p));
    let m_profile_feature = features.split(',').any(|f| f == "mclass");
    if m_profile_name || m_profile_feature {
        println!("cargo::rustc-cfg=rrkernel_mclass");
    }
}
