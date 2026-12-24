//! The WebSockets of a Durable Object. They stay open while the object sleeps.

use crate::objects::ObjectContext;
use crate::{Error, Fields, Headers, Response, Source, push_headers, text, wire};

/// One side of an open WebSocket.
pub struct Socket {
    /// The same in every event of this WebSocket.
    pub id: String,
}

pub enum SocketMessage {
    Text(String),
    Binary(Vec<u8>),
}

pub(crate) struct Handlers {
    pub message: fn(&ObjectContext, &Socket, SocketMessage) -> Result<(), Error>,
    pub close: fn(&ObjectContext, &Socket, u16, &str) -> Result<(), Error>,
}

impl Socket {
    pub(crate) fn new(id: String) -> Socket {
        Socket { id }
    }

    pub fn send_text(&self, message: &str) -> Result<(), Error> {
        wire::call(24, &[self.id.as_bytes(), "text".as_bytes(), message.as_bytes()])?;
        Ok(())
    }

    pub fn send(&self, message: &[u8]) -> Result<(), Error> {
        wire::call(24, &[self.id.as_bytes(), "bytes".as_bytes(), message])?;
        Ok(())
    }

    /// The code is 1000, or 3000 to 4999.
    pub fn close(&self, code: u16, reason: &str) -> Result<(), Error> {
        wire::call(26, &[self.id.as_bytes(), code.to_string().as_bytes(), reason.as_bytes()])?;
        Ok(())
    }

    /// What `set_data` kept with this WebSocket, and nothing before that.
    pub fn data(&self) -> Result<Vec<u8>, Error> {
        Ok(wire::call(27, &[self.id.as_bytes()])?.unwrap_or(Vec::new()).into_iter().next().unwrap_or(Vec::new()))
    }

    /// Keeps a few bytes with this WebSocket, such as who is on it.
    pub fn set_data(&self, data: &[u8]) -> Result<(), Error> {
        wire::call(28, &[self.id.as_bytes(), data])?;
        Ok(())
    }
}

impl Response {
    /// The answer to a request whose WebSocket was accepted.
    pub fn websocket() -> Response {
        Response { status: 101, headers: Vec::new(), body: Vec::new(), after: Vec::new(), source: Source::Bytes }
    }
}

pub(crate) fn run(handlers: &Handlers, object: &ObjectContext, kind: &str, mut event: Fields) -> Result<(), Error> {
    let socket = Socket::new(text(event.next()));
    if kind == "close" {
        let code = text(event.next()).parse::<u16>().unwrap_or(1006);
        return (handlers.close)(object, &socket, code, &text(event.next()));
    }
    let is_text = text(event.next()) == "text";
    let data = event.next().unwrap_or(Vec::new());
    let message = if is_text { SocketMessage::Text(text(Some(data))) } else { SocketMessage::Binary(data) };
    (handlers.message)(object, &socket, message)
}

/// A WebSocket that lasts as long as this event, for a Worker without a Durable Object.
pub struct WebSocket {
    id: String,
}

impl WebSocket {
    /// Opens one to another server. The URL starts with https or http.
    pub fn connect(url: &str, headers: &Headers) -> Result<WebSocket, Error> {
        let mut fields = vec![url.as_bytes()];
        push_headers(&mut fields, headers);
        Ok(WebSocket { id: text(wire::call(39, &fields[..])?.unwrap_or(Vec::new()).into_iter().next()) })
    }

    /// Takes the one that the request asks for. Answer with `Response::websocket().then(work, socket.keep())`, and in the
    /// work get it back with `WebSocket::kept`.
    pub fn accept() -> Result<WebSocket, Error> {
        Ok(WebSocket { id: text(wire::call(39, &["".as_bytes()])?.unwrap_or(Vec::new()).into_iter().next()) })
    }

    pub fn keep(self) -> Vec<u8> {
        self.id.as_bytes().to_vec()
    }

    pub fn kept(argument: Vec<u8>) -> WebSocket {
        WebSocket { id: text(Some(argument)) }
    }

    /// Waits for the next message. `None` means that it is closed.
    pub fn receive(&self) -> Result<Option<SocketMessage>, Error> {
        let Some(fields) = wire::call(40, &[self.id.as_bytes()])? else {
            return Ok(None);
        };
        let mut fields = fields.into_iter();
        let is_text = text(fields.next()) == "text";
        let data = fields.next().unwrap_or(Vec::new());
        Ok(Some(if is_text { SocketMessage::Text(text(Some(data))) } else { SocketMessage::Binary(data) }))
    }

    pub fn send_text(&self, message: &str) -> Result<(), Error> {
        wire::call(41, &[self.id.as_bytes(), "text".as_bytes(), message.as_bytes()])?;
        Ok(())
    }

    pub fn send(&self, message: &[u8]) -> Result<(), Error> {
        wire::call(41, &[self.id.as_bytes(), "bytes".as_bytes(), message])?;
        Ok(())
    }

    pub fn close(&self, code: u16, reason: &str) -> Result<(), Error> {
        wire::call(42, &[self.id.as_bytes(), code.to_string().as_bytes(), reason.as_bytes()])?;
        Ok(())
    }
}
