from pathlib import Path
from sys import argv

home = Path(argv[1]).resolve()
source = Path.cwd()
fixture = home.joinpath("fixture.mjs").read_text().replace("/System/Volumes/Data/mnt/data/workspace/TTS", str(source))
source.joinpath(".agent-runtime/studio-fixture.mjs").write_text(fixture)

desktop = source / "apps/desktop/src-tauri/src"
main = desktop / "main.rs"
text = main.read_text()
hook = '    if let Some(action) = result.get("residentAction").and_then(|value| value.as_str()) {'
assert text.count(hook) == 1
patch = '''    if let Some(width) = result.get("studioSize").and_then(|value| value.as_f64()) {
        window.set_size(tauri::LogicalSize::new(width, 900.0)).map_err(|error| error.to_string())?;
        return Ok(serde_json::json!({"visible": window.is_visible().map_err(|error| error.to_string())?}));
    }
'''
main.write_text(text.replace(hook, patch + hook))
desktop.joinpath("probe.js").write_text(home.joinpath("desktop-probe.js").read_text())
