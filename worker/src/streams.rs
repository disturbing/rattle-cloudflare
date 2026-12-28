//! Bodies in parts, and TCP connections. All of these last as long as this event.

use crate::{Error, Headers, Request, headers, push_request, text, wire};

/// Something to read in parts.
pub struct Stream {
    pub(crate) id: String,
}

impl Stream {
    pub(crate) fn new(id: String) -> Stream {
        Stream { id }
    }

    /// Stream HTML through Cloudflare's HTMLRewriter. Replacement text is escaped.
    pub fn replace_html_text(self, selector: &str, text: &str) -> Result<Stream, Error> {
        self.rewrite(selector, "text", text)
    }

    /// Remove matching elements, including all their descendants.
    pub fn remove_html(self, selector: &str) -> Result<Stream, Error> {
        self.rewrite(selector, "remove", "")
    }

    fn rewrite(self, selector: &str, action: &str, value: &str) -> Result<Stream, Error> {
        let fields = &[self.id.as_bytes(), selector.as_bytes(), action.as_bytes(), value.as_bytes()];
        let result = wire::call(57, fields)?.unwrap_or(Vec::new());
        Ok(Stream::new(text(result.into_iter().next())))
    }

    /// Waits for the next part. `None` means the end.
    pub fn next(&self) -> Result<Option<Vec<u8>>, Error> {
        match wire::call(33, &[self.id.as_bytes()])? {
            Some(fields) => Ok(fields.into_iter().next()),
            None => Ok(None),
        }
    }
}

impl Stream {
    /// Says that the rest isn't wanted, which frees its connection: Cloudflare gives an event six at a time. Streams that are
    /// neither passed on nor read to the end are cancelled when the event ends.
    pub fn cancel(self) -> Result<(), Error> {
        wire::call(51, &[self.id.as_bytes()])?;
        Ok(())
    }
}

/// A response's body, while the program writes it.
pub struct Body {
    id: String,
}

impl Body {
    pub(crate) fn new() -> Body {
        Body { id: String::new() }
    }

    /// Waits until the client is ready for more. Gives an error once the client is gone.
    pub fn write(&self, bytes: &[u8]) -> Result<(), Error> {
        wire::call(34, &[self.id.as_bytes(), bytes])?;
        Ok(())
    }

    pub(crate) fn end(&self, written: &Result<(), Error>) -> Result<(), Error> {
        match written {
            Ok(()) => wire::call(35, &[self.id.as_bytes()])?,
            Err(error) => wire::call(35, &[self.id.as_bytes(), error.0.as_bytes()])?,
        };
        Ok(())
    }
}

pub struct StreamedResponse {
    pub status: u16,
    pub headers: Headers,
    pub body: Stream,
}

/// Sends a request, and gives the response as soon as its body starts.
pub fn fetch_streamed(request: &Request) -> Result<StreamedResponse, Error> {
    let mut fields = Vec::new();
    push_request(&mut fields, request);
    let mut reply = wire::call(37, &fields[..])?.unwrap_or(Vec::new()).into_iter();
    let status = text(reply.next()).parse::<u16>().unwrap_or(0);
    let body = Stream::new(text(reply.next()));
    Ok(StreamedResponse { status, headers: headers(reply), body })
}

/// An inbound connection from a service binding or Spectrum.
pub struct Connection {
    pub local_address: String,
    pub remote_address: String,
    pub protocol: String,
    pub socket: Tcp,
}

pub(crate) fn connection(mut event: crate::Fields) -> Connection {
    let stream = Stream::new(text(event.next()));
    Connection {
        local_address: text(event.next()),
        remote_address: text(event.next()),
        protocol: text(event.next()),
        socket: Tcp { stream },
    }
}

/// A TCP connection.
pub struct Tcp {
    stream: Stream,
}

impl Tcp {
    /// The address is a host and a port, such as `example.com:443`.
    pub fn connect(address: &str, tls: bool) -> Result<Tcp, Error> {
        let secure = if tls { "on" } else { "off" };
        Tcp::open(&["address".as_bytes(), address.as_bytes(), secure.as_bytes()])
    }

    /// Connects to the database of a Hyperdrive binding.
    pub fn hyperdrive(binding: &str) -> Result<Tcp, Error> {
        Tcp::open(&["binding".as_bytes(), binding.as_bytes()])
    }

    fn open(fields: &[&[u8]]) -> Result<Tcp, Error> {
        let id = text(wire::call(38, fields)?.unwrap_or(Vec::new()).into_iter().next());
        Ok(Tcp { stream: Stream::new(id) })
    }

    /// Waits for some bytes. `None` means that the other side has finished.
    pub fn read(&self) -> Result<Option<Vec<u8>>, Error> {
        self.stream.next()
    }

    pub fn write(&self, bytes: &[u8]) -> Result<(), Error> {
        wire::call(34, &[self.stream.id.as_bytes(), bytes])?;
        Ok(())
    }

    /// Says that no more will be written. Reading still works.
    pub fn finish(&self) -> Result<(), Error> {
        wire::call(35, &[self.stream.id.as_bytes()])?;
        Ok(())
    }
}
