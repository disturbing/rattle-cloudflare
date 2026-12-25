//! The Worker is in `users`. This adds a route that panics on purpose, for the tests.

use worker::{Request, Response, serve};

mod users;

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    if request.path() == "/panic" {
        panic!("asked to");
    }
    users::handle(request)
}
