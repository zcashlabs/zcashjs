mod build;
mod codec;
mod deps;
mod generate;
mod inputs;
mod mobile;
mod support;
mod tools;

use std::{env, path::PathBuf};
use support::Result;

const USAGE: &str = "\
cargo xtask build [--output PATH] [--cache PATH]
cargo xtask build-mobile [--output PATH] [--cache PATH] [--targets android,ios,host,wasi] [--variant wallet|voting]
cargo xtask prelink-apple --target TRIPLE LIBRARY OUTPUT
cargo xtask generate [--check]
cargo xtask deps";

fn is_help(option: &str) -> bool {
    matches!(option, "--help" | "-h")
}

fn main() {
    if let Err(error) = run() {
        eprintln!("xtask: {error}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_owned();
    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        Some("build") => {
            let mut output = root.join("build/sdk");
            let mut cache = root.join(".cache/sdk");
            while let Some(option) = args.next() {
                let destination = match option.as_str() {
                    help if is_help(help) => {
                        println!("{USAGE}");
                        return Ok(());
                    }
                    "--output" => &mut output,
                    "--cache" => &mut cache,
                    _ => return Err(format!("unknown build option: {option}").into()),
                };
                *destination = args
                    .next()
                    .ok_or_else(|| format!("missing value for {option}"))?
                    .into();
            }
            build::build(&root, &output, &cache)
        }
        Some("build-mobile") => {
            let mut output = root.join("build/native");
            let mut cache = root.join(".cache/sdk");
            let mut targets = vec!["android".to_string(), "ios".to_string()];
            let mut variant = mobile::Variant::Wallet;
            while let Some(option) = args.next() {
                if is_help(&option) {
                    println!("{USAGE}");
                    return Ok(());
                }
                let value = args
                    .next()
                    .ok_or_else(|| format!("missing value for {option}"))?;
                match option.as_str() {
                    "--output" => output = value.into(),
                    "--cache" => cache = value.into(),
                    "--targets" => targets = value.split(',').map(String::from).collect(),
                    "--variant" => variant = value.parse()?,
                    _ => return Err(format!("unknown build-mobile option: {option}").into()),
                }
            }
            mobile::build(&root, &output, &cache, &targets, variant)
        }
        Some("prelink-apple") => {
            // The step build-mobile applies to each iOS library, for any Apple target
            // (an aarch64-apple-darwin staticlib checks it on a Mac without the iOS SDK).
            let options: Vec<_> = args.collect();
            match options.as_slice() {
                [flag, triple, library, output] if flag == "--target" => mobile::prelink_apple(
                    &support::Runner::new(),
                    &root,
                    triple,
                    &support::absolute(library.as_ref())?,
                    &support::absolute(output.as_ref())?,
                ),
                [option] if is_help(option) => {
                    println!("{USAGE}");
                    Ok(())
                }
                _ => Err("usage: cargo xtask prelink-apple --target TRIPLE LIBRARY OUTPUT".into()),
            }
        }
        Some("generate") => {
            let options: Vec<_> = args.collect();
            match options.as_slice() {
                [] => generate::generate(&root, false),
                [option] if option == "--check" => generate::generate(&root, true),
                [option] if is_help(option) => {
                    println!("{USAGE}");
                    Ok(())
                }
                _ => Err("usage: cargo xtask generate [--check]".into()),
            }
        }
        Some("deps") => match args.next() {
            None => deps::check(&root),
            Some(option) if is_help(&option) => {
                println!("{USAGE}");
                Ok(())
            }
            Some(option) => Err(format!("unknown deps option: {option}").into()),
        },
        None => {
            println!("{USAGE}");
            Ok(())
        }
        Some(help) if is_help(help) => {
            println!("{USAGE}");
            Ok(())
        }
        Some(command) => Err(format!("unknown command: {command}").into()),
    }
}
