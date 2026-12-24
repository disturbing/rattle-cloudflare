//! What test/template.test.mjs changes while it runs: KV, a Durable Object, and a word to change.

use worker::{DurableObjects, Error, Kv, ObjectContext, Request, Response, Socket, SocketMessage, Worker};

const VERSION: &str = "one";

fn main() {
    Worker::new().fetch(handle).object("Room", room, ring).websocket("Room", said, left).run();
}

fn handle(request: Request) -> Response {
    match route(&request) {
        Ok(response) => response,
        Err(error) => Response::text(500, &error.0),
    }
}

fn route(request: &Request) -> Result<Response, Error> {
    match request.path() {
        "/put" => {
            Kv::new("USERS").put("k", &request.body[..])?;
            Ok(Response::text(200, "put"))
        }
        "/get" => Ok(Response::new(200, "text/plain", Kv::new("USERS").get("k")?.unwrap_or(Vec::new()))),
        "/room" => DurableObjects::new("ROOMS").fetch("a", request),
        _ => Ok(Response::text(200, VERSION)),
    }
}

fn room(object: &ObjectContext, request: Request) -> Response {
    match entered(object, &request) {
        Ok(response) => response,
        Err(error) => Response::text(500, &error.0),
    }
}

fn entered(object: &ObjectContext, request: &Request) -> Result<Response, Error> {
    if request.method == "POST" {
        object.put("k", &request.body[..])?;
        return Ok(Response::text(200, "put"));
    }
    for (name, _) in request.headers.iter() {
        if name == "upgrade" {
            object.accept("all")?;
            return Ok(Response::websocket());
        }
    }
    Ok(Response::new(200, "text/plain", object.get("k")?.unwrap_or(Vec::new())))
}

fn said(_object: &ObjectContext, socket: &Socket, _message: SocketMessage) -> Result<(), Error> {
    socket.send_text(VERSION)
}

fn left(_object: &ObjectContext, _socket: &Socket, _code: u16, _reason: &str) -> Result<(), Error> {
    Ok(())
}

fn ring(_object: &ObjectContext) -> Result<(), Error> {
    Ok(())
}
