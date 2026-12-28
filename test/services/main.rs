// Exercise the host's bound socket and chained stream-to-response paths.
use worker::{Answer, Binding, Error, Json, Request, Response, Tcp, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    match route(request) {
        Ok(reply) => reply,
        Err(error) => Response::text(502, &error.0),
    }
}

fn route(request: Request) -> Result<Response, Error> {
    match request.path() {
        "/hyperdrive" => {
            let socket = Tcp::hyperdrive("DB")?;
            socket.write(&request.body[..])?;
            let mut bytes = Vec::new();
            while let Some(part) = socket.read()? {
                bytes.extend_from_slice(&part[..]);
            }
            Ok(Response::new(200, "application/octet-stream", bytes))
        }
        "/resize" => {
            let stream = Json::object(vec![("$stream", Json::int(0))]);
            let size = Json::object(vec![("width", Json::int(2))]);
            let format = Json::object(vec![("format", Json::text("image/webp"))]);
            let resized = Binding::new("IMAGES").call("input", vec![stream]).blob(request.body)
                .call("transform", vec![size]).call("output", vec![format]).call("response", vec![]);
            match resized.send()? {
                Answer::Response(reply) => Ok(reply),
                _ => Err(Error(String::from("expected an image response"))),
            }
        }
        _ => Ok(Response::text(404, "unknown test route")),
    }
}
