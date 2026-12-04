//! A panic in the native core prints where it happened, never its message, which can
//! hold wallet data (#376). The hook is process-wide, so the panic runs in a child
//! process: this test binary, re-run with only `child` (or `chained_child`) selected.
use std::process::{Command, Output};

const CHILD: &str = "ZAKURA_PANIC_HOOK_CHILD";
const SECRET: &str = "secret-wallet-data-5f1c";
const APP_HOOK: &str = "the app's panic hook ran";

#[test]
fn child() {
    if std::env::var_os(CHILD).is_none() {
        return;
    }
    // Any call installs the hook.
    assert_eq!(zcashjs_bindings_native::call(0, "identity", &[])[0], 0);
    let panicked = std::thread::spawn(|| panic!("{}", SECRET)).join();
    assert!(panicked.is_err());
}

/// As `child`, in a process where the app installed a panic hook first (#428).
#[test]
fn chained_child() {
    if std::env::var_os(CHILD).is_none() {
        return;
    }
    std::panic::set_hook(Box::new(|info| {
        use std::io::Write;
        let _ = writeln!(
            std::io::stderr(),
            "{APP_HOOK} at line {}",
            info.location().unwrap().line()
        );
    }));
    assert_eq!(zcashjs_bindings_native::call(0, "identity", &[])[0], 0);
    let panicked = std::thread::spawn(|| panic!("{}", SECRET)).join();
    assert!(panicked.is_err());
}

fn run(child: &str) -> Output {
    Command::new(std::env::current_exe().unwrap())
        .args(["--exact", child, "--nocapture", "--test-threads=1"])
        .env(CHILD, "1")
        .env_remove("ZCASHJS_NATIVE_PANIC_MESSAGES")
        .output()
        .unwrap()
}

#[test]
fn a_panic_prints_its_location_but_not_its_message() {
    let output = run("child");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stdout}\n{stderr}");
    assert!(stdout.contains("1 passed"), "the child ran: {stdout}");
    assert!(
        !stdout.contains(SECRET) && !stderr.contains(SECRET),
        "{stdout}\n{stderr}"
    );
    assert!(
        stderr.contains("zcashjs native: panicked at ")
            && stderr.contains("panic_hook.rs:")
            && stderr.contains("the message is withheld"),
        "{stderr}"
    );
}

/// A hook installed before the core's still runs, after the core's report (#428).
#[test]
fn a_previously_installed_panic_hook_still_runs() {
    let output = run("chained_child");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stdout}\n{stderr}");
    assert!(stdout.contains("1 passed"), "the child ran: {stdout}");
    let report = stderr.find("zcashjs native: panicked at ").expect(&stderr);
    let app = stderr.find(APP_HOOK).expect(&stderr);
    assert!(report < app, "{stderr}");
    assert!(!stderr.contains(SECRET), "{stderr}");
}
