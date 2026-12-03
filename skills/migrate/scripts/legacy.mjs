#!/usr/bin/env node
// Removes what PR Radar 1.x installed: the `pr-radar` local MCP server entry in
// the Claude desktop app's config and the ~/.pr-radar folder. PR Radar 2.x is a
// mod and needs neither.
//
//   node legacy.mjs check    report what is left from 1.x (changes nothing)
//   node legacy.mjs remove   remove it
//
// The desktop app keeps its config in memory and rewrites the file on its own
// schedule, which silently restores edits made while it runs. `remove`
// therefore starts a background guard that keeps the entry out for 30 minutes;
// once the app restarts it loads the edited file and keeps it.
//
// Test overrides: PR_RADAR_HOME (old install dir), PR_RADAR_CONFIG (config
// file), PR_RADAR_GUARD_MINUTES (guard window).

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_NAME = "pr-radar";
const GUARD_MINUTES = Number(process.env.PR_RADAR_GUARD_MINUTES) || 30;
const LEGACY_DIR = process.env.PR_RADAR_HOME || path.join(os.homedir(), ".pr-radar");
const GUARD_FILE = path.join(os.tmpdir(), "pr-radar-legacy-guard.json");

function configPath() {
  if (process.env.PR_RADAR_CONFIG) return process.env.PR_RADAR_CONFIG;
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json");
  if (process.platform === "win32") {
    const roaming = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Claude");
    // Microsoft Store (MSIX) installs redirect AppData into their package folder.
    const packages = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Packages");
    let msix = null;
    try {
      const pkg = fs.readdirSync(packages).find((d) => /^(AnthropicPBC\.)?Claude_/i.test(d));
      if (pkg) msix = path.join(packages, pkg, "LocalCache", "Roaming", "Claude");
    } catch {}
    const dir = msix && fs.existsSync(msix) && !fs.existsSync(path.join(roaming, "claude_desktop_config.json")) ? msix : roaming;
    return path.join(dir, "claude_desktop_config.json");
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "Claude", "claude_desktop_config.json");
}

function readConfig(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  return text.trim() ? JSON.parse(text) : {};
}

// Remove the entry once; returns true if the file was modified.
function removeEntry(file = configPath()) {
  const cfg = readConfig(file);
  if (!cfg.mcpServers || !(SERVER_NAME in cfg.mcpServers)) return false;
  delete cfg.mcpServers[SERVER_NAME];
  const tmp = `${file}.pr-radar.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return true;
}

function check() {
  const file = configPath();
  let entry = null;
  let error = null;
  try {
    entry = readConfig(file).mcpServers?.[SERVER_NAME] || null;
  } catch (e) {
    error = e.message;
  }
  return {
    desktopConfig: file,
    configError: error,
    legacyServerEntry: !!entry,
    legacyFolder: fs.existsSync(LEGACY_DIR) ? LEGACY_DIR : null,
    anythingLeft: !!entry || fs.existsSync(LEGACY_DIR),
  };
}

function remove() {
  const changed = removeEntry();
  fs.rmSync(LEGACY_DIR, { recursive: true, force: true });
  const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(GUARD_FILE, JSON.stringify({ token, config: configPath(), until: Date.now() + GUARD_MINUTES * 60_000 }));
  spawn(process.execPath, [fileURLToPath(import.meta.url), "guard", token], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  return { ok: true, configChanged: changed, folderRemoved: LEGACY_DIR, guardMinutes: GUARD_MINUTES };
}

async function guard(token) {
  for (;;) {
    let g;
    try {
      g = JSON.parse(fs.readFileSync(GUARD_FILE, "utf8"));
    } catch {
      return;
    }
    if (g.token !== token) return;
    if (Date.now() > g.until) {
      fs.rmSync(GUARD_FILE, { force: true });
      return;
    }
    try {
      removeEntry(g.config);
    } catch {} // file mid-write by the app; next tick retries
    await new Promise((r) => setTimeout(r, 300));
  }
}

const [cmd, arg] = process.argv.slice(2);
const out = (obj) => console.log(JSON.stringify(obj, null, 2));
switch (cmd) {
  case "check": out(check()); break;
  case "remove": out(remove()); break;
  case "guard": await guard(arg); break;
  default:
    console.error("usage: node legacy.mjs <check|remove>");
    process.exitCode = 2;
}
