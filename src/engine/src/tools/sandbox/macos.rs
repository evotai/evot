//! macOS Seatbelt protects HOME, not every path outside the workspace.
//! Path parameters are data: never interpolate filesystem names into SBPL.
use std::collections::BTreeSet;
use std::path::Path;
use std::path::PathBuf;

use super::SandboxSupport;

pub fn check_available() -> SandboxSupport {
    match std::process::Command::new("/usr/bin/sandbox-exec")
        .args(["-n", "no-network", "true"])
        .output()
    {
        Ok(o) if o.status.success() => SandboxSupport::Available,
        _ => SandboxSupport::Unavailable("sandbox-exec not available".into()),
    }
}

pub fn wrap_command(
    cmd: &mut tokio::process::Command,
    allowed_dirs: &[PathBuf],
) -> Result<(), String> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("Cannot sandbox bash without an absolute HOME")?
        .canonicalize()
        .map_err(|e| format!("Cannot resolve HOME: {e}"))?;
    if !home.is_dir() {
        return Err("Sandbox HOME is not a directory".into());
    }
    let original = cmd.as_std();
    let mut wrapper = tokio::process::Command::new("/usr/bin/sandbox-exec");
    let mut profile = String::from("(version 1)\n(allow default)\n(deny file-read* file-write* (subpath (param \"HOME_DIR\")) (with no-log))\n");
    parameter(&mut wrapper, "HOME_DIR", &home);
    let mut ancestors = BTreeSet::from([home.clone()]);
    for (i, dir) in allowed_dirs.iter().enumerate() {
        let name = format!("DIR_{i}");
        parameter(&mut wrapper, &name, dir);
        profile.push_str(&format!(
            "(allow file-read* file-write* (subpath (param \"{name}\")))\n"
        ));
        ancestors.extend(
            dir.ancestors()
                .skip(1)
                .take_while(|p| p.starts_with(&home))
                .map(Path::to_owned),
        );
    }
    for (i, dir) in ancestors.into_iter().enumerate() {
        let name = format!("META_{i}");
        parameter(&mut wrapper, &name, &dir);
        profile.push_str(&format!(
            "(allow file-read-metadata (literal (param \"{name}\")))\n"
        ));
    }
    wrapper
        .arg("-p")
        .arg(profile)
        .arg(original.get_program())
        .args(original.get_args());
    *cmd = wrapper;
    Ok(())
}

fn parameter(cmd: &mut tokio::process::Command, name: &str, path: &Path) {
    let mut assignment = std::ffi::OsString::from(name);
    assignment.push("=");
    assignment.push(path);
    cmd.arg("-D").arg(assignment);
}
