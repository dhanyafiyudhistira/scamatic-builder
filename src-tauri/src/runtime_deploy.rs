use base64::{Engine, engine::general_purpose::STANDARD};
use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
use serde::Deserialize;
use std::{
    collections::HashMap,
    fs::File,
    io::Read,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
};

const CREATE_NEW_CONSOLE: u32 = 0x00000010;
const PACKAGE_FORMAT: &str = "scamatic-runtime-files/v1";
const MAX_METADATA_BYTES: u64 = 256 * 1024;
static ACTIVE_PROMPT: Mutex<()> = Mutex::new(());

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    label: String,
    config_file: String,
    actions: HashMap<String, Action>,
}

#[derive(Deserialize)]
struct Action {
    label: String,
    effect: String,
    commands: Vec<Vec<String>>,
}

#[derive(Deserialize)]
struct Manifest {
    format: String,
    target: String,
}

#[derive(Deserialize)]
struct Package {
    name: String,
    scripts: HashMap<String, String>,
}

fn targets() -> HashMap<String, Target> {
    serde_json::from_str(include_str!("../../shared/runtime-deployment-targets.json"))
        .expect("compiled runtime deployment targets must be valid")
}

fn package_file(directory: &Path, name: &str) -> Result<PathBuf, String> {
    let file = directory.join(name).canonicalize().map_err(|_| {
        format!("The selected folder is missing {name}. Select an extracted runtime ZIP.")
    })?;
    if !file.starts_with(directory) || !file.is_file() {
        return Err(format!(
            "{name} must be a file inside the selected runtime folder."
        ));
    }
    Ok(file)
}

fn read_package_json<T: serde::de::DeserializeOwned>(
    directory: &Path,
    name: &str,
) -> Result<T, String> {
    let file = package_file(directory, name)?;
    let mut bytes = Vec::new();
    File::open(file)
        .and_then(|file| file.take(MAX_METADATA_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|error| format!("Could not read {name}: {error}"))?;
    if bytes.len() as u64 > MAX_METADATA_BYTES {
        return Err(format!(
            "{name} is larger than expected for a runtime package."
        ));
    }
    serde_json::from_slice(&bytes)
        .map_err(|_| format!("{name} is not valid runtime package metadata."))
}

fn validate_package(folder: &Path, target_id: &str, target: &Target) -> Result<(), String> {
    let directory = folder
        .canonicalize()
        .map_err(|error| format!("Could not open the selected folder: {error}"))?;
    let manifest: Manifest = read_package_json(&directory, "runtime-manifest.json")?;
    if manifest.format != PACKAGE_FORMAT || manifest.target != target_id {
        return Err(format!(
            "Select a runtime ZIP exported for {}.",
            target.label
        ));
    }
    let package: Package = read_package_json(&directory, "package.json")?;
    if package.name != "scamatic-hosted-runtime"
        || package.scripts.get("verify").map(String::as_str)
            != Some("node hosted-runtime/verify.js")
        || package.scripts.get("start").map(String::as_str) != Some("node hosted-runtime/server.js")
    {
        return Err("The selected folder does not have the hosted runtime package scripts.".into());
    }
    for name in [
        "package-lock.json",
        "deployment.json",
        "dist/index.html",
        &target.config_file,
    ] {
        package_file(&directory, name)?;
    }
    Ok(())
}

fn ps_literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

fn terminal_script(action: &Action) -> String {
    let mut script = String::from(
        "function Invoke-RuntimeCli([string]$name, [string[]]$cliArgs) {\n\
           $cli = Get-Command ($name + '.cmd'), ($name + '.exe') -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1\n\
           if (-not $cli) { throw \"$name is not on PATH. See DEPLOY.md for installation steps.\" }\n\
           Write-Host ('> ' + $name + ' ' + ($cliArgs -join ' '))\n\
           & $cli.Source @cliArgs\n\
           if ($LASTEXITCODE -ne 0) { throw \"$name exited with code $LASTEXITCODE.\" }\n\
         }\ntry {\n\
           Set-Location -LiteralPath $env:SCAMATIC_DEPLOY_DIRECTORY -ErrorAction Stop\n\
           Write-Host 'SCAMATIC hosted runtime deployment'\n\
           Write-Host (Get-Location)\n",
    );
    for command in &action.commands {
        let (program, args) = command
            .split_first()
            .expect("a CLI step must include a program");
        let args = args
            .iter()
            .map(|arg| ps_literal(arg))
            .collect::<Vec<_>>()
            .join(",");
        script.push_str(&format!(
            "  Invoke-RuntimeCli {} @({args})\n",
            ps_literal(program)
        ));
    }
    script.push_str("} catch { Write-Host $_.Exception.Message -ForegroundColor Red }\n");
    script
}

pub fn open(
    window: tauri::WebviewWindow,
    target_id: &str,
    action_id: &str,
) -> Result<bool, String> {
    let targets = targets();
    let target = targets
        .get(target_id)
        .ok_or("Unknown runtime deployment target.")?;
    let action = target
        .actions
        .get(action_id)
        .ok_or("That action is unavailable for this target.")?;
    let _prompt = ACTIVE_PROMPT
        .try_lock()
        .map_err(|_| "A deployment prompt is already open.")?;
    let Some(folder) = FileDialog::new()
        .set_parent(&window)
        .set_title("Select the extracted runtime package folder")
        .pick_folder()
    else {
        return Ok(false);
    };
    validate_package(&folder, target_id, target)?;
    let commands = action
        .commands
        .iter()
        .map(|command| command.join(" "))
        .collect::<Vec<_>>()
        .join("\n");
    let description = format!(
        "{}\n{}\n\nFolder: {}\n\n{}\n\n{}\n\nAllow these commands to run in a new terminal?",
        target.label,
        action.label,
        folder.display(),
        commands,
        action.effect
    );
    let approved = MessageDialog::new()
        .set_parent(&window)
        .set_title("Allow SCAMATIC to use your terminal?")
        .set_description(description)
        .set_level(MessageLevel::Warning)
        .set_buttons(MessageButtons::YesNo)
        .show()
        == MessageDialogResult::Yes;
    if !approved {
        return Ok(false);
    }

    let windows =
        std::env::var_os("SystemRoot").ok_or("Windows system directory is unavailable.")?;
    let powershell = PathBuf::from(windows).join("System32/WindowsPowerShell/v1.0/powershell.exe");
    // The selected folder is data, passed separately from the compiled shell script.
    let script = STANDARD.encode(
        terminal_script(action)
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    );
    Command::new(powershell)
        .current_dir(&folder)
        .env("SCAMATIC_DEPLOY_DIRECTORY", &folder)
        .creation_flags(CREATE_NEW_CONSOLE)
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NoExit",
            "-EncodedCommand",
            &script,
        ])
        .spawn()
        .map_err(|error| format!("Could not open the deployment terminal: {error}"))?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_recipes_keep_production_explicit_and_stop_after_a_failed_step() {
        let targets = targets();
        for provider in ["vercel", "netlify"] {
            let preview = terminal_script(&targets[provider].actions["preview"]);
            let production = terminal_script(&targets[provider].actions["production"]);
            assert!(!preview.contains("--prod"));
            assert!(production.contains("'deploy','--prod'"));
            assert!(preview.contains("if ($LASTEXITCODE -ne 0) { throw"));
        }
        let node = terminal_script(&targets["node"].actions["start"]);
        assert!(node.contains(
            "Set-Location -LiteralPath $env:SCAMATIC_DEPLOY_DIRECTORY -ErrorAction Stop"
        ));
        assert!(node.contains("'ci','--omit=dev'"));
        assert!(node.contains("'run','verify'"));
        assert!(node.contains("Invoke-RuntimeCli 'npm' @('start')"));
    }
}
