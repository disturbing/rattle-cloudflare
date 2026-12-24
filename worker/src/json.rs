//! JSON values. A number is kept as it is written, so none loses digits.

use crate::Error;

const MOST_DEPTH: usize = 128;

#[derive(Debug, Clone, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Number(String),
    Text(String),
    List(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl Json {
    pub fn text(value: &str) -> Json {
        Json::Text(String::from(value))
    }

    pub fn int(value: i64) -> Json {
        Json::Number(value.to_string())
    }

    pub fn object(members: Vec<(&str, Json)>) -> Json {
        let mut all = Vec::new();
        for (name, value) in members.into_iter() {
            all.push((String::from(name), value));
        }
        Json::Object(all)
    }

    /// A member of an object. `None` if this is no object, or has no such member.
    pub fn get(&self, name: &str) -> Option<&Json> {
        if let Json::Object(members) = self {
            for (key, value) in members.iter() {
                if key == name {
                    return Some(value);
                }
            }
        }
        None
    }

    pub fn at(&self, index: usize) -> Option<&Json> {
        match self {
            Json::List(items) if index < items.len() => Some(&items[index]),
            _ => None,
        }
    }

    pub fn as_text(&self) -> Option<&str> {
        match self {
            Json::Text(text) => Some(text.as_str()),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Json::Number(number) => match number.parse::<i64>() {
                Ok(number) => Some(number),
                Err(_) => None,
            },
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Json::Bool(value) => Some(*value),
            _ => None,
        }
    }

    pub fn write(&self) -> String {
        let mut out = String::new();
        self.write_to(&mut out);
        out
    }

    fn write_to(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
            Json::Number(number) => out.push_str(number),
            Json::Text(text) => quote(text, out),
            Json::List(items) => {
                out.push('[');
                let mut first = true;
                for item in items.iter() {
                    if !first {
                        out.push(',');
                    }
                    first = false;
                    item.write_to(out);
                }
                out.push(']');
            }
            Json::Object(members) => {
                out.push('{');
                let mut first = true;
                for (name, value) in members.iter() {
                    if !first {
                        out.push(',');
                    }
                    first = false;
                    quote(name, out);
                    out.push(':');
                    value.write_to(out);
                }
                out.push('}');
            }
        }
    }

    pub fn parse(source: &str) -> Result<Json, Error> {
        let mut parser = Parser { source, bytes: source.as_bytes(), at: 0 };
        let value = parser.value(0)?;
        parser.space();
        if parser.at < parser.bytes.len() {
            return Err(parser.wrong());
        }
        Ok(value)
    }
}

fn quote(text: &str, out: &mut String) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            c if (c as u32) < 32 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

struct Parser<'a> {
    source: &'a str,
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Parser<'a> {
    fn wrong(&self) -> Error {
        Error(format!("not JSON, at byte {}", self.at))
    }

    /// The next byte, and 0 at the end. JSON has no byte 0 outside a string, and there it is an error.
    fn peek(&self) -> u8 {
        if self.at < self.bytes.len() { self.bytes[self.at] } else { 0 }
    }

    fn space(&mut self) {
        while matches!(self.peek(), b' ' | b'\n' | b'\r' | b'\t') {
            self.at += 1;
        }
    }

    fn expect(&mut self, word: &str, value: Json) -> Result<Json, Error> {
        if !self.bytes[self.at..].starts_with(word.as_bytes()) {
            return Err(self.wrong());
        }
        self.at += word.len();
        Ok(value)
    }

    fn value(&mut self, depth: usize) -> Result<Json, Error> {
        if depth > MOST_DEPTH {
            return Err(Error(String::from("this JSON is nested too deeply")));
        }
        self.space();
        match self.peek() {
            b'n' => self.expect("null", Json::Null),
            b't' => self.expect("true", Json::Bool(true)),
            b'f' => self.expect("false", Json::Bool(false)),
            b'"' => Ok(Json::Text(self.string()?)),
            b'[' => {
                self.at += 1;
                let mut items = Vec::new();
                self.space();
                if self.peek() == b']' {
                    self.at += 1;
                    return Ok(Json::List(items));
                }
                loop {
                    items.push(self.value(depth + 1)?);
                    if self.ends(b']')? {
                        return Ok(Json::List(items));
                    }
                }
            }
            b'{' => {
                self.at += 1;
                let mut members = Vec::new();
                self.space();
                if self.peek() == b'}' {
                    self.at += 1;
                    return Ok(Json::Object(members));
                }
                loop {
                    self.space();
                    let name = self.string()?;
                    self.space();
                    if self.peek() != b':' {
                        return Err(self.wrong());
                    }
                    self.at += 1;
                    members.push((name, self.value(depth + 1)?));
                    if self.ends(b'}')? {
                        return Ok(Json::Object(members));
                    }
                }
            }
            _ => self.number(),
        }
    }

    /// Whether a list or an object ends here. If not, there is a comma.
    fn ends(&mut self, end: u8) -> Result<bool, Error> {
        self.space();
        let next = self.peek();
        if next != b',' && next != end {
            return Err(self.wrong());
        }
        self.at += 1;
        Ok(next == end)
    }

    fn digits(&mut self) -> Result<(), Error> {
        let start = self.at;
        while self.peek().is_ascii_digit() {
            self.at += 1;
        }
        if self.at == start { Err(self.wrong()) } else { Ok(()) }
    }

    fn number(&mut self) -> Result<Json, Error> {
        let start = self.at;
        if self.peek() == b'-' {
            self.at += 1;
        }
        if self.peek() == b'0' {
            self.at += 1;
        } else {
            self.digits()?;
        }
        if self.peek() == b'.' {
            self.at += 1;
            self.digits()?;
        }
        if matches!(self.peek(), b'e' | b'E') {
            self.at += 1;
            if matches!(self.peek(), b'+' | b'-') {
                self.at += 1;
            }
            self.digits()?;
        }
        Ok(Json::Number(String::from(&self.source[start..self.at])))
    }

    fn string(&mut self) -> Result<String, Error> {
        if self.peek() != b'"' {
            return Err(self.wrong());
        }
        self.at += 1;
        let mut out = String::new();
        let mut start = self.at;
        loop {
            let next = self.peek();
            if next < 32 {
                return Err(self.wrong());
            }
            if next != b'"' && next != b'\\' {
                self.at += 1;
                continue;
            }
            // Both of these are ASCII, so the part before is whole characters.
            out.push_str(&self.source[start..self.at]);
            self.at += 1;
            if next == b'"' {
                return Ok(out);
            }
            let escape = self.peek();
            self.at += 1;
            out.push(match escape {
                b'"' => '"',
                b'\\' => '\\',
                b'/' => '/',
                b'b' => '\u{8}',
                b'f' => '\u{c}',
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                b'u' => self.escaped()?,
                _ => return Err(self.wrong()),
            });
            start = self.at;
        }
    }

    /// The character of a \u escape, or of two. Half of a pair becomes U+FFFD, as a string here can't hold it.
    fn escaped(&mut self) -> Result<char, Error> {
        let first = self.hex()?;
        if first >= 0xD800 && first < 0xDC00 && self.bytes[self.at..].starts_with(b"\\u") {
            let back = self.at;
            self.at += 2;
            let second = self.hex()?;
            if second >= 0xDC00 && second < 0xE000 {
                let code = 0x10000 + (first - 0xD800) * 1024 + (second - 0xDC00);
                return Ok(char::from_u32(code).unwrap_or('\u{fffd}'));
            }
            self.at = back;
        }
        Ok(char::from_u32(first).unwrap_or('\u{fffd}'))
    }

    fn hex(&mut self) -> Result<u32, Error> {
        let mut code = 0;
        let end = self.at + 4;
        while self.at < end {
            let digit = match self.peek() {
                c if c.is_ascii_digit() => c - b'0',
                c if c >= b'a' && c <= b'f' => c - b'a' + 10,
                c if c >= b'A' && c <= b'F' => c - b'A' + 10,
                _ => return Err(self.wrong()),
            };
            code = code * 16 + digit as u32;
            self.at += 1;
        }
        Ok(code)
    }
}
