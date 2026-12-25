//! GET /page?size=N answers with the size that a page gets, GET /price?cents=N&percent=N with a price after a discount, and POST
//! /longest with the length of the body's longest line. What these must always do is written in `limits.rt`, and
//! `rattle-cloudflare check` proves it.

use worker::{Request, Response, serve};

mod limits;

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    let answer = match request.path() {
        "/page" => limits::page_size(number(&request.url, "size", 20)),
        "/price" => limits::discounted(number(&request.url, "cents", 0), number(&request.url, "percent", 0)),
        "/longest" => {
            let lengths: Vec<u32> = request.body.split(|byte| *byte == b'\n').map(|line| line.len() as u32).collect();
            limits::largest(&lengths)
        }
        _ => return Response::text(404, "no such page"),
    };
    Response::text(200, &answer.to_string())
}

/// A number in the URL's query, or else the usual one.
fn number(url: &str, name: &str, usual: u32) -> u32 {
    let Some((_, query)) = url.split_once('?') else { return usual };
    for pair in query.split('&') {
        if let Some((key, value)) = pair.split_once('=') {
            if key == name {
                return value.parse::<u32>().unwrap_or(usual);
            }
        }
    }
    usual
}
