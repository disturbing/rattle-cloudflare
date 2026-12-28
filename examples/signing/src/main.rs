//! Verify GitHub's raw webhook bytes before using the App's signing key.
use std::time::UNIX_EPOCH;
use worker::{Error, Json, Request, Response, crypto, fetch_manual, serve, variable};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    if request.method != "POST" || request.path() != "/webhook" {
        return Response::text(404, "no such page");
    }
    match receive(&request) {
        Ok(reply) => reply,
        Err(_) => Response::text(500, "webhook processing failed"),
    }
}

// Reject missing, duplicate, truncated and malformed headers before verification.
fn signature(request: &Request) -> Option<Vec<u8>> {
    let mut found = None;
    for (name, value) in request.headers.iter() {
        if name == "x-hub-signature-256" {
            if found.is_some() {
                return None;
            }
            let hex = value.strip_prefix("sha256=")?;
            if hex.len() != 64 {
                return None;
            }
            let mut bytes = Vec::new();
            for pair in hex.as_bytes().chunks(2) {
                let digits = std::str::from_utf8(pair).ok()?;
                if !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return None;
                }
                bytes.push(u8::from_str_radix(digits, 16).ok()?);
            }
            found = Some(bytes);
        }
    }
    found
}

fn receive(request: &Request) -> Result<Response, Error> {
    let Some(mac) = signature(request) else {
        return Ok(Response::text(401, "invalid signature"));
    };
    if !crypto::verify_hmac_sha256("WEBHOOK_SECRET", &request.body, &mac)? {
        return Ok(Response::text(401, "invalid signature"));
    }

    // Use a fixed endpoint and do not forward the bearer token through redirects.
    let mut app = Request::get("https://api.github.com/app");
    app.headers.push((String::from("user-agent"), String::from("rattle-cloudflare")));
    app.headers.push((String::from("authorization"), format!("Bearer {}", token()?)));
    let reply = fetch_manual(&app)?;
    if reply.status != 200 {
        return Ok(Response::text(502, "GitHub App lookup failed"));
    }
    Ok(Response::text(200, "verified"))
}

fn token() -> Result<String, Error> {
    let Some(client) = variable("GITHUB_CLIENT_ID")? else {
        return Err(Error(String::from("missing App client ID")));
    };
    let Ok(elapsed) = UNIX_EPOCH.try_elapsed() else {
        return Err(Error(String::from("clock unavailable")));
    };
    let now = elapsed.as_secs();
    let claims = Json::object(vec![
        ("iat", Json::Number(now.saturating_sub(60).to_string())),
        ("exp", Json::Number(now.saturating_add(540).to_string())),
        ("iss", Json::text(&client)),
    ]);
    let header = crypto::base64url(b"{\"alg\":\"RS256\",\"typ\":\"JWT\"}")?;
    let payload = crypto::base64url(claims.write().as_bytes())?;
    let input = format!("{header}.{payload}");
    let signature = crypto::sign_rs256("GITHUB_PRIVATE_KEY", input.as_bytes())?;
    Ok(format!("{input}.{}", crypto::base64url(&signature)?))
}
