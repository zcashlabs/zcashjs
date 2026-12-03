use std::process::Command;

#[test]
fn help_and_missing_prerequisite_need_no_build_side_effects() {
    let binary = env!("CARGO_BIN_EXE_xtask");
    let help = Command::new(binary)
        .arg("--help")
        .env("PATH", "")
        .output()
        .unwrap();
    assert!(help.status.success());
    assert!(String::from_utf8_lossy(&help.stdout).contains("--cache"));
    let temp = tempfile::tempdir().unwrap();
    let output = temp.path().join("output");
    let missing = Command::new(binary)
        .args(["build", "--output"])
        .arg(&output)
        .env("PATH", "")
        .output()
        .unwrap();
    assert!(!missing.status.success());
    assert!(!output.exists());
}

#[test]
fn build_mobile_help_and_failed_prerequisites_leave_no_output() {
    let binary = env!("CARGO_BIN_EXE_xtask");
    for help in ["--help", "-h"] {
        let usage = Command::new(binary)
            .args(["build-mobile", help])
            .output()
            .unwrap();
        assert!(usage.status.success());
        assert!(String::from_utf8_lossy(&usage.stdout).contains("--targets"));
    }
    let temp = tempfile::tempdir().unwrap();
    let output = temp.path().join("output");
    let missing = Command::new(binary)
        .args(["build-mobile", "--targets", "android", "--output"])
        .arg(&output)
        .env("ANDROID_NDK_HOME", "")
        .env_remove("ANDROID_NDK_ROOT")
        .env("PATH", "")
        .output()
        .unwrap();
    assert!(!missing.status.success());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("ANDROID_NDK_HOME"));
    assert!(!output.exists());
    std::fs::create_dir(&output).unwrap();
    let existing = Command::new(binary)
        .args(["build-mobile", "--targets", "host", "--output"])
        .arg(&output)
        .env("PATH", "")
        .output()
        .unwrap();
    assert!(!existing.status.success());
    assert!(String::from_utf8_lossy(&existing.stderr).contains("choose a new --output directory"));
}
