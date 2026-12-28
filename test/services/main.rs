// Test-only routes for platform bindings with no dedicated example.
use worker::{Answer, Binding, Call, Error, Json, Request, Response, Service, Tcp, serve};

fn main() {
    serve(handle);
}

fn handle(request: Request) -> Response {
    match route(request) {
        Ok(reply) => reply,
        Err(error) => Response::text(502, &error.0),
    }
}

fn response(call: Call) -> Result<Response, Error> {
    match call.send()? {
        Answer::Response(response) => Ok(response),
        _ => Ok(Response::text(502, "expected a response")),
    }
}

fn route(request: Request) -> Result<Response, Error> {
    let value = match request.path() {
        "/hyperdrive" => {
            let socket = Tcp::hyperdrive("DB")?;
            socket.write(&request.body[..])?;
            let mut bytes = Vec::new();
            while let Some(part) = socket.read()? {
                bytes.extend_from_slice(&part[..]);
            }
            return Ok(Response::new(200, "application/octet-stream", bytes));
        }
        "/secret" => {
            let secret = Binding::new("TOKEN").call("get", vec![]).json()?;
            Json::Bool(secret.as_text() == Some("test-only"))
        }
        "/flag" => Binding::new("FLAGS")
            .call("getBooleanDetails", vec![Json::text("beta"), Json::Bool(false)]).json()?,
        "/email" => {
            let message = Json::object(vec![
                ("from", Json::text("sender@example.com")),
                ("to", Json::text(&String::from_utf8_lossy(&request.body[..]))),
                ("subject", Json::text("Local test")),
                ("text", Json::text("Hello from Rattle")),
            ]);
            Binding::new("MAIL").call("send", vec![message]).json()?
        }
        "/upload" => {
            let stream = Json::object(vec![("$stream", Json::int(0))]);
            let options = Json::object(vec![("creator", Json::text("rattle"))]);
            Binding::new("VIDEOS").call("upload", vec![stream, options]).blob(request.body).json()?
        }
        "/image" => {
            let stream = Json::object(vec![("$stream", Json::int(0))]);
            Binding::new("IMAGES").call("info", vec![stream]).blob(request.body).json()?
        }
        "/resize" => {
            let stream = Json::object(vec![("$stream", Json::int(0))]);
            let size = Json::object(vec![("width", Json::int(2))]);
            let format = Json::object(vec![("format", Json::text("image/webp"))]);
            return response(Binding::new("IMAGES").call("input", vec![stream]).blob(request.body)
                .call("transform", vec![size]).call("output", vec![format]).call("response", vec![]));
        }
        "/pipeline" => {
            let record = Json::object(vec![("event", Json::text("finished"))]);
            Binding::new("PIPE").call("send", vec![Json::List(vec![record])]).json()?
        }
        "/mtls" => return Service::new("CERT").fetch(&request),
        "/vpc" => return Service::new("PRIVATE").fetch(&request),
        "/search" => {
            let query = Json::object(vec![("query", Json::text(&String::from_utf8_lossy(&request.body[..])))]);
            Binding::new("SEARCH").call("get", vec![Json::text("docs")]).call("search", vec![query]).json()?
        }
        "/vector" => {
            let vector = Json::parse(&String::from_utf8_lossy(&request.body[..]))?;
            let options = Json::object(vec![("topK", Json::int(1)), ("returnMetadata", Json::text("all"))]);
            Binding::new("INDEX").call("query", vec![vector, options]).json()?
        }
        "/k2" => {
            let bytes = Json::object(vec![("$bytes", Json::int(0))]);
            let record = Json::object(vec![("content", bytes)]);
            Binding::new("RECORDS").call("send", vec![Json::List(vec![record])]).blob(request.body).json()?
        }
        "/screenshot" => {
            let options = Json::object(vec![("html", Json::text("<p>Rattle</p>"))]);
            return response(Binding::new("BROWSER").call("quickAction", vec![Json::text("screenshot"), options]));
        }
        _ => return Ok(Response::text(404, "unknown test route")),
    };
    Ok(Response::json(200, &value.write()))
}
