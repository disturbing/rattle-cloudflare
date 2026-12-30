//! D1 databases. Values are bound to a statement's `?`s, never written into its text.

use crate::{Error, text, wire};

/// A database, by the name of its binding.
pub struct D1 {
    binding: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Value {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

pub struct Rows {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
}

impl D1 {
    pub fn new(binding: &str) -> D1 {
        D1 { binding: String::from(binding) }
    }

    /// Runs a statement that gives rows.
    pub fn query(&self, sql: &str, values: &[Value]) -> Result<Rows, Error> {
        rows(self.run(10, sql, values)?)
    }

    /// Runs a statement that gives no rows, and returns how many it changed.
    pub fn execute(&self, sql: &str, values: &[Value]) -> Result<u64, Error> {
        number(self.run(11, sql, values)?.into_iter().next())
    }

    /// Runs the statements in order. If one fails, none of them happens.
    pub fn batch(&self, statements: &[(&str, Vec<Value>)]) -> Result<(), Error> {
        let encoded = encode_all(statements);
        let mut fields: Vec<&[u8]> = vec![self.binding.as_bytes()];
        for field in encoded.iter() {
            fields.push(&field[..]);
        }
        wire::call(31, &fields[..])?;
        Ok(())
    }

    fn run(&self, operation: u8, sql: &str, values: &[Value]) -> Result<Vec<Vec<u8>>, Error> {
        let mut encoded = Vec::new();
        for value in values.iter() {
            encoded.push(encode(value));
        }
        let mut fields: Vec<&[u8]> = vec![self.binding.as_bytes(), sql.as_bytes()];
        for value in encoded.iter() {
            fields.push(&value[..]);
        }
        Ok(wire::call(operation, &fields[..])?.unwrap_or(Vec::new()))
    }
}

/// Each statement as fields: its text, how many values it has, and those.
pub(crate) fn encode_all(statements: &[(&str, Vec<Value>)]) -> Vec<Vec<u8>> {
    let mut encoded: Vec<Vec<u8>> = Vec::new();
    for (sql, values) in statements.iter() {
        encoded.push(sql.as_bytes().to_vec());
        encoded.push(values.len().to_string().as_bytes().to_vec());
        for value in values.iter() {
            encoded.push(encode(value));
        }
    }
    encoded
}

/// A reply that holds rows: how many columns, their names, then each row's values.
pub(crate) fn rows(fields: Vec<Vec<u8>>) -> Result<Rows, Error> {
    let mut fields = fields.into_iter();
    let count = number(fields.next())? as usize;
    let mut columns = Vec::new();
    while columns.len() < count {
        columns.push(text(fields.next()));
    }
    let mut rows = Vec::new();
    let mut row = Vec::new();
    while let Some(field) = fields.next() {
        row.push(decode(&field[..])?);
        if row.len() == count {
            rows.push(row);
            row = Vec::new();
        }
    }
    Ok(Rows { columns, rows })
}

fn number(field: Option<Vec<u8>>) -> Result<u64, Error> {
    match text(field).parse::<u64>() {
        Ok(number) => Ok(number),
        Err(_) => Err(malformed()),
    }
}

pub(crate) fn encode(value: &Value) -> Vec<u8> {
    let (tag, bytes) = match value {
        Value::Null => (0, Vec::new()),
        Value::Integer(value) => (1, value.to_le_bytes().to_vec()),
        Value::Real(value) => (2, value.to_bits().to_le_bytes().to_vec()),
        Value::Text(value) => (3, value.as_bytes().to_vec()),
        Value::Blob(value) => (4, value.clone()),
    };
    let mut field = vec![tag];
    field.extend_from_slice(&bytes[..]);
    field
}

fn decode(field: &[u8]) -> Result<Value, Error> {
    let Some(tag) = field.first() else {
        return Err(malformed());
    };
    let rest = &field[1..];
    match *tag {
        0 => Ok(Value::Null),
        1 => Ok(Value::Integer(word(rest)? as i64)),
        2 => Ok(Value::Real(f64::from_bits(word(rest)?))),
        3 => Ok(Value::Text(text(Some(rest.to_vec())))),
        4 => Ok(Value::Blob(rest.to_vec())),
        _ => Err(malformed()),
    }
}

fn word(bytes: &[u8]) -> Result<u64, Error> {
    if bytes.len() != 8 {
        return Err(malformed());
    }
    let mut word = [0u8; 8];
    word.copy_from_slice(bytes);
    Ok(u64::from_le_bytes(word))
}

fn malformed() -> Error {
    Error(String::from("a malformed reply from D1"))
}
