// Test-only entry points. Never expose a signing oracle in the example Worker.
use worker::{Request, Response, crypto, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    let data = &request.body[..];
    let result = match request.path() {
        "/encode" => crypto::base64url(data).map(|s| s.into_bytes()),
        "/sha" => crypto::sha256(data),
        "/mac" => crypto::hmac_sha256("WEBHOOK_SECRET", data),
        "/missing" => crypto::hmac_sha256("NOT_CONFIGURED", data),
        "/empty" => crypto::hmac_sha256("EMPTY", data),
        "/pkcs1" => crypto::sign_rs256("OLD_KEY", data),
        "/bad" => crypto::sign_rs256("BAD_KEY", data),
        _ => return Response::text(404, "no such page"),
    };
    match result {
        Ok(bytes) => Response::new(200, "application/octet-stream", bytes),
        Err(error) => Response::text(400, &error.0),
    }
}
