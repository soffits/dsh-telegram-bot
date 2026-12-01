//! `lumigram-pgp`: Lumigram's OpenPGP core (`Lumigram/LumigramPGP/rust`) as a command, so a bot can take part in
//! Lumigram's encrypted chats with exactly the app's keys, messages, notations and limits.
//!
//! One JSON request on stdin, one JSON response on stdout: the requests and the `{"ok":…}` / `{"error":…}` answers
//! of the app's C ABI (`lumigram_pgp_call`), with one difference. A secret key is never part of a request or an
//! answer: the request names files (`secretKeyFile`, and `passphraseFile` for a protected key), and this program
//! reads them, unlocks the key and adds the post-quantum subkey the way Lumigram does on import (derived from the
//! key, so the fingerprint stays). Operations that would hand back secret material are refused. Two operations are
//! this program's own: `generate` writes a new key to a file, and `notations` names the notations Lumigram writes.

use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};

use serde_json::{Map, Value, json};
use zeroize::Zeroize;

const LUMIGRAM_COMMIT: &str = include_str!("../LUMIGRAM_COMMIT");

/// Operations passed through to the core. Everything that returns a secret key is left out.
const PASSED: &[&str] = &[
    "inspectPublic",
    "ownKeyStatus",
    "encrypt",
    "decrypt",
    "safetyCode",
    "encryptFile",
    "decryptFile",
    "clearsign",
    "verifyClearsigned",
    "shareKey",
    "certifiedBy",
    "mergePublic",
];

/// Fields that carry secret keys in the core's requests; here they come only from files.
const SECRET_FIELDS: &[&str] = &["secretKey", "secretKeys", "certifiers"];

/// Larger key or passphrase files are refused (the core allows keys up to 256 KiB).
const MAX_SECRET_FILE: u64 = 256 * 1024;

fn failure(code: &str, detail: impl Into<String>) -> Value {
    json!({ "error": { "code": code, "detail": detail.into() } })
}

/// The core's error in `answer`, or `detail` when it gave none.
fn error_of(answer: &Value, detail: &str) -> Value {
    answer.get("error").map_or_else(|| failure("internal", detail), |e| json!({ "error": e }))
}

fn core(request: &Value) -> Value {
    let mut bytes = serde_json::to_vec(request).unwrap_or_default();
    let response = lumigram_pgp::call(&bytes);
    bytes.zeroize();
    serde_json::from_slice(&response)
        .unwrap_or_else(|_| failure("internal", "the core answered with something other than JSON"))
}

fn read_secret_file(path: &str, what: &str) -> Result<String, Value> {
    let size = fs::metadata(path).map_err(|e| failure("badRequest", format!("{what}: {e}")))?.len();
    if size > MAX_SECRET_FILE {
        return Err(failure("tooLarge", format!("{what} is larger than {MAX_SECRET_FILE} bytes")));
    }
    fs::read_to_string(path).map_err(|e| failure("badRequest", format!("{what}: {e}")))
}

/// The unlocked secret key in `request["secretKeyFile"]`, with Lumigram's post-quantum subkey.
fn own_secret(request: &mut Map<String, Value>) -> Result<Option<String>, Value> {
    let Some(path) = request.remove("secretKeyFile") else {
        return Ok(None);
    };
    let path = path.as_str().ok_or_else(|| failure("badRequest", "secretKeyFile must be a path"))?.to_owned();
    let mut passphrase = match request.remove("passphraseFile") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(p)) => {
            let mut text = read_secret_file(&p, "passphraseFile")?;
            // Like gpg --passphrase-file: the first line.
            let line = text.lines().next().unwrap_or("").to_owned();
            text.zeroize();
            line
        }
        Some(_) => return Err(failure("badRequest", "passphraseFile must be a path")),
    };
    let armored = read_secret_file(&path, "secretKeyFile");
    let mut armored = match armored {
        Ok(a) => a,
        Err(e) => {
            passphrase.zeroize();
            return Err(e);
        }
    };
    let mut imported = core(&json!({ "op": "importSecret", "armored": armored, "passphrase": passphrase }));
    armored.zeroize();
    passphrase.zeroize();
    let Some(mut unlocked) = imported["ok"]["secretKey"].as_str().map(str::to_owned) else {
        return Err(error_of(&imported, "import failed"));
    };
    wipe(&mut imported);
    let mut upgraded = core(&json!({ "op": "withPqSubkey", "secretKey": unlocked }));
    unlocked.zeroize();
    let secret =
        upgraded["ok"]["secretKey"].as_str().map(str::to_owned).ok_or_else(|| error_of(&upgraded, "upgrade failed"));
    wipe(&mut upgraded);
    secret.map(Some)
}

/// Overwrites every string in `value` before it is dropped.
fn wipe(value: &mut Value) {
    match value {
        Value::String(s) => s.zeroize(),
        Value::Array(items) => items.iter_mut().for_each(wipe),
        Value::Object(map) => map.values_mut().for_each(wipe),
        _ => {}
    }
}

/// `generate`: a new key, written to `secretKeyOutFile` (created, never replaced, readable only by its owner); the
/// answer is its public part.
fn generate(request: &Map<String, Value>) -> Value {
    let (Some(user_id), Some(out)) =
        (request.get("userId").and_then(Value::as_str), request.get("secretKeyOutFile").and_then(Value::as_str))
    else {
        return failure("badRequest", "generate needs userId and secretKeyOutFile");
    };
    let mut made = core(&json!({ "op": "generate", "userId": user_id }));
    let Some(secret) = made["ok"]["secretKey"].as_str() else {
        return made;
    };
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let written =
        options.open(out).and_then(|mut file| file.write_all(secret.as_bytes()).and_then(|_| file.sync_all()));
    let key = made["ok"]["key"].take();
    wipe(&mut made);
    match written {
        Ok(()) => json!({ "ok": { "key": key } }),
        Err(e) => failure("badRequest", format!("secretKeyOutFile: {e}")),
    }
}

/// The names of the signature notations Lumigram writes (the chat a message was written in; a file's kind, name and
/// caption), all in the domain of the core's chat notation.
fn notations() -> Value {
    let chat = lumigram_pgp::ops::CHAT_NOTATION;
    let domain = chat.split_once('@').map_or("", |(_, domain)| domain);
    json!({ "ok": {
        "chat": chat,
        "media": format!("media@{domain}"),
        "fileName": format!("filename@{domain}"),
        "caption": format!("caption@{domain}"),
    } })
}

fn handle(input: &[u8]) -> Value {
    let Ok(Value::Object(mut request)) = serde_json::from_slice::<Value>(input) else {
        return failure("badRequest", "the request must be one JSON object");
    };
    let op = request.get("op").and_then(Value::as_str).unwrap_or("").to_owned();
    if op == "generate" {
        return generate(&request);
    }
    if op == "notations" {
        return notations();
    }
    if !PASSED.contains(&op.as_str()) {
        return failure("badRequest", format!("unsupported operation {op:?}"));
    }
    if SECRET_FIELDS.iter().any(|f| request.contains_key(*f)) {
        return failure("badRequest", "secret keys are named by path (secretKeyFile), never sent");
    }
    let secret = match own_secret(&mut request) {
        Ok(s) => s,
        Err(e) => return e,
    };
    if let Some(secret) = secret {
        let field = if op == "decryptFile" { json!([secret]) } else { json!(secret) };
        request.insert(if op == "decryptFile" { "secretKeys" } else { "secretKey" }.to_owned(), field);
    }
    let mut request = Value::Object(request);
    let response = core(&request);
    wipe(&mut request);
    response
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("lumigram-pgp {} (Lumigram {})", env!("CARGO_PKG_VERSION"), LUMIGRAM_COMMIT.trim());
        return;
    }
    let mut input = Vec::new();
    if io::stdin().take(lumigram_pgp::MAX_REQUEST as u64 + 1).read_to_end(&mut input).is_err() {
        std::process::exit(2);
    }
    let mut response =
        if input.len() > lumigram_pgp::MAX_REQUEST { failure("tooLarge", "request too large") } else { handle(&input) };
    input.zeroize();
    let mut out = serde_json::to_vec(&response).unwrap_or_default();
    wipe(&mut response);
    let written = io::stdout().write_all(&out).and_then(|_| io::stdout().flush());
    out.zeroize();
    if written.is_err() {
        std::process::exit(2);
    }
}
