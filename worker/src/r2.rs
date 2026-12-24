//! R2 buckets.

use crate::{Error, text, wire};

/// A bucket, by the name of its binding.
pub struct R2 {
    binding: String,
}

pub struct Object {
    pub body: Vec<u8>,
    /// Empty if the object has none.
    pub content_type: String,
}

impl R2 {
    pub fn new(binding: &str) -> R2 {
        R2 { binding: String::from(binding) }
    }

    pub fn get(&self, key: &str) -> Result<Option<Object>, Error> {
        match wire::call(7, &[self.binding.as_bytes(), key.as_bytes()])? {
            Some(fields) => {
                let mut fields = fields.into_iter();
                let body = fields.next().unwrap_or(Vec::new());
                Ok(Some(Object { body, content_type: text(fields.next()) }))
            }
            None => Ok(None),
        }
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
