use worker::{Binding, Request, Response, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    if request.path() != "/version" || request.method != "GET" {
        return Response::text(404, "no such page");
    }
    match Binding::new("VERSION").get("id").json() {
        Ok(id) => Response::json(200, &id.write()),
        Err(_) => Response::text(502, "missing version"),
    }
}
