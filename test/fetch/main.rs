// Test-only entry points. A Worker that fetches whatever it is told to must never be deployed.
use worker::{FetchError, Request, Response, fetch, fetch_within, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    let target = Request::get(header(&request, "x-target"));
    if request.path() == "/plain" {
        return match fetch(&target) {
            Ok(response) => response,
            Err(error) => Response::text(502, &error.0),
        };
    }
    let Ok(limit) = header(&request, "x-limit").parse::<u32>() else {
        return Response::text(400, "x-limit is not a number");
    };
    match fetch_within(&target, limit) {
        Ok(response) => response,
        Err(FetchError::TimedOut) => Response::text(504, "timed out"),
        Err(FetchError::Failed(error)) => Response::text(502, &error.0),
    }
}

fn header<'a>(request: &'a Request, name: &str) -> &'a str {
    for (key, value) in request.headers.iter() {
        if key.as_str() == name {
            return value.as_str();
        }
    }
    ""
}
