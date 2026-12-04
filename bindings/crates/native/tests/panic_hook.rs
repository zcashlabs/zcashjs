//! A panic in the native core prints where it happened, never its message, which can
//! hold wallet data (#376). The hook is process-wide, so the panic runs in a child
//! process: this test binary, re-run with only `child` selected.
use std::process::Command;

const CHILD: &str = "ZAKURA_PANIC_HOOK_CHILD";
const SECRET: &str = "secret-wallet-data-5f1c";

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

#[test]
fn a_panic_prints_its_location_but_not_its_message() {
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "child", "--nocapture", "--test-threads=1"])
        .env(CHILD, "1")
        .env_remove("ZCASHJS_NATIVE_PANIC_MESSAGES")
        .output()
        .unwrap();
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
