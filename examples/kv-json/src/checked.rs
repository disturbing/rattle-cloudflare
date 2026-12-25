//! For `rattle-cloudflare check`: the Worker without the route that panics on purpose, which is all that `main.rs` adds.

use worker::serve;

mod users;

fn main() {
    serve(users::handle);
}
