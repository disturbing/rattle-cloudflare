use worker::{Request, Response, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    match request.path() {
        "/" => Response::text(200, "Hello from Rattle!"),
        _ => Response::text(404, "no such page"),
    }
}
