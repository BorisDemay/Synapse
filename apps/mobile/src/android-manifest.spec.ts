import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const main = "src-tauri/gen/android/app/src/main";
const manifest = readFileSync(`${main}/AndroidManifest.xml`, "utf8");
const rules = readFileSync(`${main}/res/xml/data_extraction_rules.xml`, "utf8");
const activity = readFileSync(
  `${main}/java/com/borisdemay/synapse/MainActivity.kt`,
  "utf8",
);

describe("Android hardening (ADR 0027)", () => {
  it("keeps the app's data out of backups and device transfers", () => {
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:fullBackupContent="false"');
    expect(manifest).toContain(
      'android:dataExtractionRules="@xml/data_extraction_rules"',
    );
    for (const section of ["cloud-backup", "device-transfer"]) {
      const body = rules.split(`<${section}>`)[1]?.split(`</${section}>`)[0];
      for (const domain of [
        "root",
        "file",
        "database",
        "sharedpref",
        "external",
        "device_root",
        "device_file",
        "device_database",
        "device_sharedpref",
      ]) {
        expect(body).toContain(`<exclude domain="${domain}" path="." />`);
      }
    }
  });

  it("opts out of WebView metrics and exports only the launcher", () => {
    expect(manifest).toMatch(
      /android:name="android\.webkit\.WebView\.MetricsOptOut"\s+android:value="true"/u,
    );
    expect(manifest.match(/android:exported="true"/gu)).toHaveLength(1);
    expect(manifest.match(/<intent-filter>/gu)).toHaveLength(1);
    expect(manifest).not.toContain("LEANBACK");
    expect(manifest).not.toContain("FileProvider");
    expect(manifest).not.toMatch(/<(service|provider)\b/u);
    // Receivers appear only to remove those that libraries merge in.
    for (const receiver of manifest.match(/<receiver\b[^>]*>/gu) ?? []) {
      expect(receiver).toContain('tools:node="remove"');
    }
  });

  it("protects the screen before content exists and never debugs release", () => {
    const secure = activity.indexOf("FLAG_SECURE");
    const created = activity.indexOf("super.onCreate");
    expect(secure).toBeGreaterThan(-1);
    expect(secure).toBeLessThan(created);
    expect(activity).toContain(
      "WebView.setWebContentsDebuggingEnabled(debuggable)",
    );
  });
});
