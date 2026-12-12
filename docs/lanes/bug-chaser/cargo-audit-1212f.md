# cargo-audit 0 vulns for 0.4.1 (PLAN_INBOX_1212F F2, idea-2439)

Command: `cargo-audit audit -f src-tauri/Cargo.lock --db <fresh clone, 1641 advisories>` (cargo-audit 0.23.0).
Fix: `cargo update -p cookie -p serde_json -p url` (plain update, no --precise needed; Cargo.toml untouched).

| crate | before | after | advisories closed |
|---|---|---|---|
| cookie | 0.18.2 | 0.18.4 | RUSTSEC-2026-0594 |
| serde_json | 1.0.154 | 1.0.157 | RUSTSEC-2026-0650, -0659, -0649 |
| url | 2.5.8 | 2.5.9 | RUSTSEC-2026-0592 |
| form_urlencoded (dragged in by url) | 1.2.2 | 1.2.3 | none |

Resolver side effect (no crate added or removed): the cssparser-macros 0.7.1 `syn` edge moved from syn 3.0.9 to syn 2.0.119 (Cargo.lock ~:733). Both versions were already in the lock and cssparser-macros allows `>=2,<4`.

Result: 0 vulnerabilities, 7 allowed warnings.

## Remaining warnings (six transitive via Tauri 2 / its Linux deps, one direct; none is a vulnerability)
- chrono 0.4.45 RUSTSEC-2026-0543 unmaintained: notice only, no known exploit; pulled by tauri deps.
- proc-macro-error 1.0.4 RUSTSEC-2024-0370 unmaintained: build-time proc-macro only, not in the shipped binary's runtime.
- rustls-pemfile 2.2.0 RUSTSEC-2025-0134 unmaintained: notice only, no known vuln. Correction (Gemini spot-check rn-c726fef74aa3, 1212H H2): this is a DIRECT dependency, not via Tauri or reqwest. vibesquad-desktop is its only dependent (src-tauri/Cargo.toml:40; `rustls_pemfile::certs` at src-tauri/src/main.rs:810 and :1001). We own the migration to `rustls_pki_types::pem::PemObject` (already in the tree via rustls 0.23); queued post-stable as idea-2465.
- zbus_names 4.3.5 RUSTSEC-2026-0371, zvariant 5.15.1 -0370, zvariant_derive 5.15.1 -0372 unmaintained: D-Bus stack used only on Linux (notifications); no exploit, upstream rename/migration.
- glib 0.18.5 RUSTSEC-2024-0429 unsound (VariantStrIter Iterator impls): fix needs glib >=0.20, which the gtk-rs 0.18 line used by Tauri 2 (wry/tao) cannot take without a Tauri/gtk-rs major bump. Linux GTK only (not in Windows/macOS builds, which are what ships for 0.4.1); we do not call glib::VariantStrIter. Not reachable from our code.

## Verification
- `cargo metadata --locked` OK; `cargo check --locked -p serde_json -p url -p cookie -p form_urlencoded` OK on Linux.
- Full `cargo check`/`cargo test` of src-tauri could NOT run on this box: libdbus-sys build needs `pkg-config` + libdbus-1-dev (not installed, no sudo). Windows/macOS compile the desktop build via @rel. Toolchain (rustc 1.100.1) installed under ~/.cache/vs-test-tmp/bug-1212f-cargo (CARGO_HOME/RUSTUP_HOME).
- `npm run licenses:refresh-cargo` rewrote server/cargo-licenses.json and public/THIRD-PARTY-LICENSES.txt (4 version lines). test/generate-licenses, public-release, credits-attribution: 41 pass / 0 fail.
