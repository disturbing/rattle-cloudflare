// Test-only entry points. Never expose a signing oracle in the example Worker.
use worker::{Request, Response, crypto, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    let data = &request.body[..];
    // To seal and to open, the body is the length of `bound` in one byte, then `bound`, then the data.
    let (size, rest) = match data.split_first() { Some((size, rest)) => (*size as usize, rest), None => (0, data) };
    let (bound, content) = if size <= rest.len() { rest.split_at(size) } else { (rest, rest) };
    let result = match request.path() {
        "/encode" => crypto::base64url(data).map(|s| s.into_bytes()),
        "/sha" => crypto::sha256(data),
        "/mac" => crypto::hmac_sha256("WEBHOOK_SECRET", data),
        "/missing" => crypto::hmac_sha256("NOT_CONFIGURED", data),
        "/empty" => crypto::hmac_sha256("EMPTY", data),
        "/pkcs1" => crypto::sign_rs256("OLD_KEY", data),
        "/bad" => crypto::sign_rs256("BAD_KEY", data),
        "/seal" => crypto::seal("KEY", content, bound),
        "/open" => crypto::open("KEY", content, bound),
        "/open-other" => crypto::open("OTHER_KEY", content, bound),
        "/seal-missing" => crypto::seal("NOT_CONFIGURED", content, bound),
        "/open-missing" => crypto::open("NOT_CONFIGURED", content, bound),
        "/seal-malformed" => crypto::seal("MALFORMED_KEY", content, bound),
        "/open-malformed" => crypto::open("MALFORMED_KEY", content, bound),
        _ => return Response::text(404, "no such page"),
    };
    match result {
        Ok(bytes) => Response::new(200, "application/octet-stream", bytes),
        Err(error) => Response::text(400, &error.0),
    }
}
