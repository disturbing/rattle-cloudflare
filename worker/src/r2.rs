//! R2 buckets.

use crate::{Error, Keys, Stream, keys, text, wire};

/// A bucket, by the name of its binding.
pub struct R2 {
    binding: String,
}

pub struct Object {
    pub body: Vec<u8>,
    /// Empty if the object has none.
    pub content_type: String,
}

pub struct StreamedObject {
    pub body: Stream,
    /// Empty if the object has none.
    pub content_type: String,
}

impl R2 {
    pub fn new(binding: &str) -> R2 {
        R2 { binding: String::from(binding) }
    }

    pub fn get(&self, key: &str) -> Result<Option<Object>, Error> {
        object(wire::call(7, &[self.binding.as_bytes(), key.as_bytes()])?)
    }

    /// Pass the body straight to `Response::stream`, or read it in parts with `Stream::next`.
    pub fn get_streamed(&self, key: &str) -> Result<Option<StreamedObject>, Error> {
        let Some(fields) = wire::call(54, &[self.binding.as_bytes(), key.as_bytes()])? else {
            return Ok(None);
        };
        let mut fields = fields.into_iter();
        Ok(Some(StreamedObject { body: Stream::new(text(fields.next())), content_type: text(fields.next()) }))
    }

    /// Only this many bytes of the object, from this one on.
    pub fn get_range(&self, key: &str, offset: u64, length: u64) -> Result<Option<Object>, Error> {
        let (offset, length) = (offset.to_string(), length.to_string());
        object(wire::call(7, &[self.binding.as_bytes(), key.as_bytes(), offset.as_bytes(), length.as_bytes()])?)
    }

    /// Some of the keys that start so. Give an empty cursor first, and then the last list's until that is empty.
    pub fn list(&self, prefix: &str, cursor: &str) -> Result<Keys, Error> {
        keys(wire::call(30, &[self.binding.as_bytes(), prefix.as_bytes(), cursor.as_bytes()])?)
    }

    /// An empty content type gives the object none.
    pub fn put(&self, key: &str, body: &[u8], content_type: &str) -> Result<(), Error> {
        wire::call(8, &[self.binding.as_bytes(), key.as_bytes(), body, content_type.as_bytes()])?;
        Ok(())
    }

    pub fn delete(&self, key: &str) -> Result<(), Error> {
        wire::call(9, &[self.binding.as_bytes(), key.as_bytes()])?;
        Ok(())
    }
}

fn object(reply: Option<Vec<Vec<u8>>>) -> Result<Option<Object>, Error> {
    let Some(fields) = reply else {
        return Ok(None);
    };
    let mut fields = fields.into_iter();
    let body = fields.next().unwrap_or(Vec::new());
    Ok(Some(Object { body, content_type: text(fields.next()) }))
}
