//! GET /page?size=N answers with the size that a page gets, GET /price?cents=N&percent=N with a price after a discount, and POST
//! /longest with the length of the body's longest line. The rules in handler.rt cover the response status and those in limits.rt
//! cover the numbers in these calculations.

use worker::serve;

mod handler;
mod limits;

fn main() {
    serve(handler::handle);
}
