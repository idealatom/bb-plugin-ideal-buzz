// System notifications on a Mac. Codex has none for plugins, and macOS shows them only for an app. So this builds a tiny one.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pageLink } from "./codex.js";

/** With a title, it shows a notification. A click on that starts it again, without one. */
const SCRIPT = `
set theTitle to do shell script "printenv BUZZ_TITLE || true"
if theTitle is "" then
  open location "${pageLink("/")}"
else
  display notification (do shell script "printenv BUZZ_TEXT || true") with title theTitle sound name "Glass"
  delay 1
end if`;

const run = (command: string, ...args: string[]) => execFileSync(command, args, { timeout: 30_000, stdio: "pipe" });

function build(app: string, home: string, icon: string): void {
  const draft = mkdtempSync(join(home, "notifier-"));
  try {
    const [built, svg] = [join(draft, "Buzz.app"), join(draft, "icon.svg")];
    const [plist, resources] = [join(built, "Contents", "Info.plist"), join(built, "Contents", "Resources")];
    run("osacompile", "-o", built, "-e", SCRIPT);
    // The bee on white. Without the script's own set of icons, macOS takes the one in the file.
    writeFileSync(svg, icon.replace('viewBox="0 0 24 24"', 'viewBox="-5 -5 34 34"').replace(">", '><path d="M-5-5h34v34H-5z" fill="#fff" stroke="none"/>'));
    // It fails at 1024.
    run("sips", "-s", "format", "icns", "--resampleHeightWidth", "512", "512", svg, "--out", join(resources, "applet.icns"));
    rmSync(join(resources, "Assets.car"));
    run("plutil", "-remove", "CFBundleIconName", plist);
    run("plutil", "-insert", "CFBundleIdentifier", "-string", "io.github.idealatom.buzz-for-codex", plist);
    // Not in the Dock.
    run("plutil", "-insert", "LSUIElement", "-bool", "true", plist);
    run("codesign", "--force", "--sign", "-", built);
    renameSync(built, app);
  } finally {
    rmSync(draft, { recursive: true });
  }
}

/** The app is in this folder. `icon` is an SVG. */
export const notifier = (home: string, icon: string) => (title: string, text: string): void => {
  const app = join(home, "Buzz.app");
  if (!existsSync(app)) build(app, home, icon);
  run("open", "-g", "-n", "--env", `BUZZ_TITLE=${title}`, "--env", `BUZZ_TEXT=${text}`, app);
};
