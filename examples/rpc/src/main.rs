//! Test entry point. The optional crash method exercises panic propagation.
use worker::{Answer, Arguments, Error};

mod handlers;

fn main() {
    handlers::worker().method("default", "crash", crash).run();
}

fn crash(arguments: Arguments) -> Result<Answer, Error> {
    Ok(Answer::Json(arguments.values[9].clone()))
}
