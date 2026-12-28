//! All API handlers without the deliberately panicking test method.
mod handlers;

fn main() {
    handlers::worker().run();
}
