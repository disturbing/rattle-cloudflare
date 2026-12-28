use worker::{DurableObjects, Request, Response, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    if request.method != "POST" || request.path() != "/echo" {
        return Response::text(404, "POST bytes to /echo");
    }
    // Send just the body to one named instance. Never forward client cookies or authorization.
    let mut message = Request::get("http://container/echo");
    message.method = String::from("POST");
    message.body = request.body;
    match DurableObjects::new("ECHO").fetch("example", &message) {
        Ok(response) => response,
        Err(_) => Response::text(502, "container unavailable"),
    }
}
