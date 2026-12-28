//! A chat: a WebSocket to /rooms/ROOM/NAME gets what everyone in that room says. The room is a Durable Object.

use worker::{DurableObjects, Error, ObjectContext, Request, Response, Socket, SocketMessage, Worker, fetch};

mod messages;
use messages::Delivery;

const EVERYONE: &str = "everyone";

fn main() {
    Worker::new()
        .fetch(handle)
        .object("Room", enter, no_alarm)
        .websocket("Room", say, leave)
        .run();
}

fn handle(request: Request) -> Response {
    if request.path() == "/later" {
        return Response::text(202, "accepted").then(later, request.body);
    }
    let room = match request.path().strip_prefix("/rooms/") {
        Some(rest) => match rest.find('/') {
            Some(at) => String::from(&rest[..at]),
            None => return Response::text(404, "a room and a name"),
        },
        None => return Response::text(404, "no such page"),
    };
    match DurableObjects::new("ROOMS").fetch(&room, &request) {
        Ok(response) => response,
        Err(error) => Response::text(500, &error.0),
    }
}

/// Work that the client doesn't wait for.
fn later(body: Vec<u8>) -> Result<(), Error> {
    let mut request = Request::get("https://log.example/");
    request.method = String::from("POST");
    request.body = body;
    fetch(&request)?;
    Ok(())
}

fn enter(room: &ObjectContext, request: Request) -> Response {
    let mut is_websocket = false;
    for (name, value) in request.headers.iter() {
        if name == "upgrade" && value == "websocket" {
            is_websocket = true;
        }
    }
    if !is_websocket {
        return Response::text(426, "this needs a WebSocket");
    }
    let name = match request.path().rfind('/') {
        Some(at) => request.path().get(at.saturating_add(1)..).unwrap_or(""),
        None => "",
    };
    match entered(room, name) {
        Ok(()) => Response::websocket(),
        Err(error) => Response::text(500, &error.0),
    }
}

fn entered(room: &ObjectContext, name: &str) -> Result<(), Error> {
    let socket = room.accept(EVERYONE)?;
    socket.set_data(name.as_bytes())?;
    tell(room, &format!("{name} enters {}", room.name))
}

fn say(room: &ObjectContext, socket: &Socket, message: SocketMessage) -> Result<(), Error> {
    match messages::route(message) {
        Delivery::Close(code) => socket.close(code, "bye"),
        Delivery::Broadcast(text) => tell(room, &format!("{}: {text}", name(socket)?)),
        Delivery::Echo(bytes) => socket.send(&bytes[..]),
    }
}

fn leave(room: &ObjectContext, socket: &Socket, code: u16, _reason: &str) -> Result<(), Error> {
    let line = format!("{} leaves ({code})", name(socket)?);
    for other in room.sockets(EVERYONE)?.iter() {
        if other.id != socket.id {
            other.send_text(&line)?;
        }
    }
    Ok(())
}

fn name(socket: &Socket) -> Result<String, Error> {
    Ok(String::from_utf8_lossy(&socket.data()?[..]).into_owned())
}

fn tell(room: &ObjectContext, line: &str) -> Result<(), Error> {
    for socket in room.sockets(EVERYONE)?.iter() {
        socket.send_text(line)?;
    }
    Ok(())
}

fn no_alarm(_room: &ObjectContext) -> Result<(), Error> {
    Ok(())
}
