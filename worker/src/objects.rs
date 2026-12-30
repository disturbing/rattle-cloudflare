//! Durable Object handlers and storage.

use crate::bindings::Binding;
use crate::d1::{self, Rows, Value};
use crate::sockets::{Handlers, Socket};
use crate::{Error, Request, Response, text, wire};

pub(crate) struct Class {
    pub name: String,
    pub fetch: fn(&ObjectContext, Request) -> Response,
    pub alarm: fn(&ObjectContext) -> Result<(), Error>,
    pub sockets: Option<Handlers>,
}

/// The Durable Object that is running, with its storage and in-memory signal queues.
pub struct ObjectContext {
    /// The name that it was called by, or its id if the runtime doesn't give that.
    pub name: String,
}

impl ObjectContext {
    /// In a fetch handler, wait for a named signal. True means signalled, false
    /// means timeout. A disconnect is an error. Maximum timeout is 2,147,483,647 ms.
    pub fn wait_for_signal(&self, name: &str, timeout_ms: u32) -> Result<bool, Error> {
        Ok(wire::call(64, &[name.as_bytes(), timeout_ms.to_string().as_bytes()])?.is_some())
    }

    /// Wake the oldest matching request. Signals sent to an empty queue are lost.
    pub fn wake_one(&self, name: &str) -> Result<bool, Error> {
        Ok(self.signals(name, "one")? != 0)
    }

    /// Wake all current requests waiting for this name and return how many woke.
    pub fn wake_all(&self, name: &str) -> Result<u32, Error> {
        self.signals(name, "all")
    }

    /// A snapshot of the current queue length. Another request can change it.
    pub fn waiting(&self, name: &str) -> Result<u32, Error> {
        self.signals(name, "count")
    }

    fn signals(&self, name: &str, action: &str) -> Result<u32, Error> {
        let reply = wire::call(65, &[name.as_bytes(), action.as_bytes()])?.unwrap_or(Vec::new());
        text(reply.into_iter().next()).parse::<u32>().map_err(|_| Error(String::from("invalid signal count")))
    }

    pub fn get(&self, key: &str) -> Result<Option<Vec<u8>>, Error> {
        match wire::call(14, &[key.as_bytes()])? {
            Some(fields) => Ok(fields.into_iter().next()),
            None => Ok(None),
        }
    }

    pub fn put(&self, key: &str, value: &[u8]) -> Result<(), Error> {
        wire::call(15, &[key.as_bytes(), value])?;
        Ok(())
    }

    pub fn delete(&self, key: &str) -> Result<(), Error> {
        wire::call(16, &[key.as_bytes()])?;
        Ok(())
    }

    /// Runs a statement on the object's own SQLite database. The values are bound to its `?`s.
    pub fn sql(&self, sql: &str, values: &[Value]) -> Result<Rows, Error> {
        let mut encoded = Vec::new();
        for value in values.iter() {
            encoded.push(d1::encode(value));
        }
        let mut fields = vec![sql.as_bytes()];
        for value in encoded.iter() {
            fields.push(&value[..]);
        }
        d1::rows(wire::call(17, &fields[..])?.unwrap_or(Vec::new()))
    }

    /// Runs the statements in order, in one transaction. If one fails, none of them happens. Several `sql` calls,
    /// or several statements in one, don't have that: what ran before the one that fails stays.
    pub fn batch(&self, statements: &[(&str, Vec<Value>)]) -> Result<(), Error> {
        let encoded = d1::encode_all(statements);
        let mut fields: Vec<&[u8]> = Vec::new();
        for field in encoded.iter() {
            fields.push(&field[..]);
        }
        wire::call(69, &fields[..])?;
        Ok(())
    }

    /// When the alarm is set for, in milliseconds since 1970.
    pub fn alarm(&self) -> Result<Option<u64>, Error> {
        let time = Binding::storage().call("getAlarm", Vec::new()).json()?;
        Ok(match time.as_i64() {
            Some(time) => Some(time as u64),
            None => None,
        })
    }

    pub fn delete_alarm(&self) -> Result<(), Error> {
        Binding::storage().call("deleteAlarm", Vec::new()).json()?;
        Ok(())
    }

    /// Deletes everything that the object has stored.
    pub fn delete_all(&self) -> Result<(), Error> {
        Binding::storage().call("deleteAll", Vec::new()).json()?;
        Ok(())
    }

    /// Takes the WebSocket that the request asks for, under a tag. Answer the request with `Response::websocket`.
    pub fn accept(&self, tag: &str) -> Result<Socket, Error> {
        Ok(Socket::new(text(wire::call(23, &[tag.as_bytes()])?.unwrap_or(Vec::new()).into_iter().next())))
    }

    /// The object's open WebSockets that have this tag.
    pub fn sockets(&self, tag: &str) -> Result<Vec<Socket>, Error> {
        let mut sockets = Vec::new();
        for id in wire::call(25, &[tag.as_bytes()])?.unwrap_or(Vec::new()).into_iter() {
            sockets.push(Socket::new(text(Some(id))));
        }
        Ok(sockets)
    }

    /// Runs the alarm handler at this time, in milliseconds since 1970. An object has one alarm.
    pub fn set_alarm(&self, time: u64) -> Result<(), Error> {
        wire::call(18, &[time.to_string().as_bytes()])?;
        Ok(())
    }
}
