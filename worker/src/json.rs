//! JSON values. A number is kept as it is written, so none loses digits.

use crate::Error;
use std::borrow::Cow;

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
            Json::Number(number) => whole(number.as_str()),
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
        parse(source)
    }
}

/// JSON to read and not to keep. A number, and a text or a name without escapes, is a part of the source and no copy, which takes
/// about a third less time than `Json`.
#[derive(Debug, Clone, PartialEq)]
pub enum JsonRef<'a> {
    Null,
    Bool(bool),
    Number(&'a str),
    Text(Cow<'a, str>),
    List(Vec<JsonRef<'a>>),
    Object(Vec<(Cow<'a, str>, JsonRef<'a>)>),
}

impl<'a> JsonRef<'a> {
    pub fn parse(source: &'a str) -> Result<JsonRef<'a>, Error> {
        parse(source)
    }

    /// A member of an object. `None` if this is no object, or has no such member.
    pub fn get(&self, name: &str) -> Option<&JsonRef<'a>> {
        if let JsonRef::Object(members) = self {
            for (key, value) in members.iter() {
                if text_of(key) == name {
                    return Some(value);
                }
            }
        }
        None
    }

    pub fn at(&self, index: usize) -> Option<&JsonRef<'a>> {
        match self {
            JsonRef::List(items) if index < items.len() => Some(&items[index]),
            _ => None,
        }
    }

    pub fn as_text(&self) -> Option<&str> {
        match self {
            JsonRef::Text(text) => Some(text_of(text)),
            _ => None,
        }
    }

    pub fn as_i64(&self) -> Option<i64> {
        match self {
            JsonRef::Number(number) => whole(number),
            _ => None,
        }
    }

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            JsonRef::Bool(value) => Some(*value),
            _ => None,
        }
    }
}

fn text_of<'a>(text: &'a Cow<'_, str>) -> &'a str {
    match text {
        Cow::Borrowed(text) => text,
        Cow::Owned(text) => text.as_str(),
    }
}

/// As `parse::<i64>()`, which takes several times as long for the short numbers that are usual.
fn whole(number: &str) -> Option<i64> {
    let bytes = number.as_bytes();
    // So many digits always fit.
    if bytes.len() > 18 {
        return number.parse::<i64>().ok();
    }
    let is_negative = byte(bytes, 0) == b'-';
    let mut at = if is_negative { 1 } else { 0 };
    if at == bytes.len() {
        return None;
    }
    let mut value = 0;
    while at < bytes.len() {
        let next = byte(bytes, at);
        if next < b'0' || next > b'9' {
            return number.parse::<i64>().ok();
        }
        value = value * 10 + (next - b'0') as i64;
        at += 1;
    }
    Some(if is_negative { -value } else { value })
}

/// What the parser makes.
trait Tree<'a>: Sized {
    type Text;

    fn plain(text: &'a str) -> Self::Text;
    fn unescaped(text: String) -> Self::Text;

    fn null() -> Self;
    fn bool(value: bool) -> Self;
    fn number(number: &'a str) -> Self;
    fn text(text: Self::Text) -> Self;
    fn list(items: Vec<Self>) -> Self;
    fn object(members: Vec<(Self::Text, Self)>) -> Self;
}

impl<'a> Tree<'a> for Json {
    type Text = String;

    fn plain(text: &'a str) -> String {
        String::from(text)
    }

    fn unescaped(text: String) -> String {
        text
    }

    fn null() -> Json {
        Json::Null
    }

    fn bool(value: bool) -> Json {
        Json::Bool(value)
    }

    fn number(number: &'a str) -> Json {
        Json::Number(String::from(number))
    }

    fn text(text: String) -> Json {
        Json::Text(text)
    }

    fn list(items: Vec<Json>) -> Json {
        Json::List(items)
    }

    fn object(members: Vec<(String, Json)>) -> Json {
        Json::Object(members)
    }
}

impl<'a> Tree<'a> for JsonRef<'a> {
    type Text = Cow<'a, str>;

    fn plain(text: &'a str) -> Cow<'a, str> {
        Cow::Borrowed(text)
    }

    fn unescaped(text: String) -> Cow<'a, str> {
        Cow::Owned(text)
    }

    fn null() -> JsonRef<'a> {
        JsonRef::Null
    }

    fn bool(value: bool) -> JsonRef<'a> {
        JsonRef::Bool(value)
    }

    fn number(number: &'a str) -> JsonRef<'a> {
        JsonRef::Number(number)
    }

    fn text(text: Cow<'a, str>) -> JsonRef<'a> {
        JsonRef::Text(text)
    }

    fn list(items: Vec<JsonRef<'a>>) -> JsonRef<'a> {
        JsonRef::List(items)
    }

    fn object(members: Vec<(Cow<'a, str>, JsonRef<'a>)>) -> JsonRef<'a> {
        JsonRef::Object(members)
    }
}

fn parse<'a, T: Tree<'a>>(source: &'a str) -> Result<T, Error> {
    let mut parser = Parser { source, bytes: source.as_bytes(), at: 0, failed: false, why: String::new() };
    let first = parser.next();
    let value = parser.value::<T>(first, 0);
    if !parser.failed {
        parser.next();
        if parser.at < parser.bytes.len() {
            parser.wrong();
        }
    }
    if parser.failed { Err(Error(parser.why)) } else { Ok(value) }
}

/// The byte there, and 0 past the end. An index would be checked once more, by a call that is also told where in the program it
/// is made: that took over a third of the time to parse. SAFETY: the condition is that check.
#[inline(always)]
fn byte(bytes: &[u8], at: usize) -> u8 {
    if at < bytes.len() { unsafe { *bytes.get_unchecked(at) } } else { 0 }
}

/// The first place from `at` on with a byte that a string can't have as it is, or the end. Such a byte is ASCII, so what is
/// before it is whole characters. At the end, byte() returns 0, which stops the scan like a literal control character.
#[inline(always)]
fn plain_until(bytes: &[u8], mut at: usize) -> usize {
    loop {
        let byte = byte(bytes, at);
        // The first is for a control character or a quote: 34 ^ 2 is 32, and the bytes below 32 stay below it.
        if byte ^ 2 <= 32 || byte == b'\\' {
            return at;
        }
        at += 1;
    }
}

fn quote(text: &str, out: &mut String) {
    let bytes = text.as_bytes();
    out.push('"');
    let mut start = 0;
    let mut at = plain_until(bytes, 0);
    while at < bytes.len() {
        out.push_str(&text[start..at]);
        match bytes[at] {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            b'\n' => out.push_str("\\n"),
            // The remaining bytes are controls (00..1f). Write their four hex digits
            // directly, without formatting a temporary String for each escape.
            other => {
                out.push_str(if other < 16 { "\\u000" } else { "\\u001" });
                out.push(b"0123456789abcdef"[(other & 15) as usize] as char);
            }
        }
        start = at + 1;
        at = plain_until(bytes, start);
    }
    out.push_str(if start == 0 { text } else { &text[start..] });
    out.push('"');
}

/// Its methods give plain values, and note an error in `failed`. A `Result` is passed through memory, which for the many small
/// values here costs more than reading them.
struct Parser<'a> {
    source: &'a str,
    bytes: &'a [u8],
    at: usize,
    failed: bool,
    why: String,
}

impl<'a> Parser<'a> {
    fn fail(&mut self, why: String) {
        if !self.failed {
            self.failed = true;
            self.why = why;
        }
    }

    #[inline(never)]
    fn wrong(&mut self) {
        self.fail(format!("not JSON, at byte {}", self.at));
    }

    /// The byte there, and 0 past the end. JSON has no byte 0, so that is an error everywhere.
    #[inline]
    fn byte(&self, at: usize) -> u8 {
        byte(self.bytes, at)
    }

    /// Goes to the next byte that isn't white space, and gives it.
    #[inline]
    fn next(&mut self) -> u8 {
        let next = self.byte(self.at);
        if next > b' ' { next } else { self.space() }
    }

    fn space(&mut self) -> u8 {
        let bytes = self.bytes;
        let mut at = self.at;
        while matches!(byte(bytes, at), b' ' | b'\n' | b'\r' | b'\t') {
            at += 1;
        }
        self.at = at;
        byte(bytes, at)
    }

    fn expect<T>(&mut self, word: &str, value: T) -> T {
        if self.bytes[self.at..].starts_with(word.as_bytes()) {
            self.at += word.len();
        } else {
            self.wrong();
        }
        value
    }

    /// The value that starts here, with this byte.
    fn value<T: Tree<'a>>(&mut self, first: u8, depth: usize) -> T {
        if depth > MOST_DEPTH {
            self.fail(String::from("this JSON is nested too deeply"));
            return T::null();
        }
        match first {
            b'"' => T::text(self.string::<T>()),
            b'{' => T::object(self.object::<T>(depth)),
            b'[' => T::list(self.list::<T>(depth)),
            b'n' => self.expect("null", T::null()),
            b't' => self.expect("true", T::bool(true)),
            b'f' => self.expect("false", T::bool(false)),
            _ => T::number(self.number(first)),
        }
    }

    /// The same, without a call of `value` for the two kinds that are most common.
    #[inline(always)]
    fn child<T: Tree<'a>>(&mut self, first: u8, depth: usize) -> T {
        match first {
            b'"' if depth <= MOST_DEPTH => T::text(self.string::<T>()),
            b'0'..=b'9' if depth <= MOST_DEPTH => T::number(self.number(first)),
            _ => self.value::<T>(first, depth),
        }
    }

    fn list<T: Tree<'a>>(&mut self, depth: usize) -> Vec<T> {
        self.at += 1;
        let mut next = self.next();
        if next == b']' {
            self.at += 1;
            return Vec::new();
        }
        let mut items = Vec::with_capacity(4);
        loop {
            items.push(self.child::<T>(next, depth + 1));
            if self.ends(b']') {
                return items;
            }
            next = self.next();
        }
    }

    fn object<T: Tree<'a>>(&mut self, depth: usize) -> Vec<(T::Text, T)> {
        self.at += 1;
        let mut next = self.next();
        if next == b'}' {
            self.at += 1;
            return Vec::new();
        }
        let mut members = Vec::with_capacity(4);
        loop {
            if next != b'"' {
                self.wrong();
                return members;
            }
            let name = self.string::<T>();
            if self.next() != b':' || self.failed {
                self.wrong();
                return members;
            }
            self.at += 1;
            let first = self.next();
            members.push((name, self.child::<T>(first, depth + 1)));
            if self.ends(b'}') {
                return members;
            }
            next = self.next();
        }
    }

    /// Whether a list or an object ends here, which it does after an error too. If not, there is a comma.
    #[inline]
    fn ends(&mut self, end: u8) -> bool {
        if self.failed {
            return true;
        }
        let next = self.next();
        if next != b',' && next != end {
            self.wrong();
            return true;
        }
        self.at += 1;
        next == end
    }

    /// Goes past digits, of which there has to be one, and gives the byte after them.
    fn digits(&mut self) -> u8 {
        let bytes = self.bytes;
        let mut at = self.at;
        while byte(bytes, at).is_ascii_digit() {
            at += 1;
        }
        if at == self.at {
            self.wrong();
        }
        self.at = at;
        byte(bytes, at)
    }

    /// The source from there to here.
    /// SAFETY: `start` is an earlier `at`, and after a mistake nothing calls this with an `at` past the end. Both are beside an
    /// ASCII byte that was read, or at the end, so no character is split. Checking it takes a sixth of the time to parse.
    #[inline]
    fn since(&self, start: usize) -> &'a str {
        unsafe { self.source.get_unchecked(start..self.at) }
    }

    fn number(&mut self, first: u8) -> &'a str {
        let start = self.at;
        let mut next = first;
        if next == b'-' {
            self.at += 1;
            next = self.byte(self.at);
        }
        if next == b'0' {
            self.at += 1;
            next = self.byte(self.at);
        } else {
            next = self.digits();
        }
        if next == b'.' {
            self.at += 1;
            next = self.digits();
        }
        if next == b'e' || next == b'E' {
            self.at += 1;
            if matches!(self.byte(self.at), b'+' | b'-') {
                self.at += 1;
            }
            self.digits();
        }
        self.since(start)
    }

    /// Goes to the next byte of a string that isn't there as itself, and gives it.
    #[inline]
    fn plain(&mut self) -> u8 {
        self.at = plain_until(self.bytes, self.at);
        self.byte(self.at)
    }

    /// The string whose first quote is here.
    #[inline(always)]
    fn string<T: Tree<'a>>(&mut self) -> T::Text {
        self.at += 1;
        let start = self.at;
        let next = self.plain();
        if next == b'"' {
            let text = self.since(start);
            self.at += 1;
            return T::plain(text);
        }
        T::unescaped(self.unescaped(start, next))
    }

    /// The string from its first byte, with the cursor at its first escape or an invalid byte.
    fn unescaped(&mut self, start: usize, mut next: u8) -> String {
        // No escape is shorter than what it stands for.
        let mut end = self.at;
        while self.byte(end) == b'\\' {
            end = plain_until(self.bytes, end + 2);
        }
        let mut out = String::with_capacity(end - start);
        out.push_str(self.since(start));
        while next == b'\\' {
            let escape = self.byte(self.at + 1);
            self.at += 2;
            let char = match escape {
                b'"' => '"',
                b'\\' => '\\',
                b'/' => '/',
                b'b' => '\u{8}',
                b'f' => '\u{c}',
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                b'u' => self.escaped(),
                _ => {
                    self.wrong();
                    return out;
                }
            };
            if self.failed {
                return out;
            }
            out.push(char);
            let start = self.at;
            next = self.plain();
            out.push_str(self.since(start));
        }
        if next == b'"' {
            self.at += 1;
        } else {
            self.wrong();
        }
        out
    }

    /// The character of a \u escape, or of two. Half of a pair becomes U+FFFD, as a string here can't hold it.
    fn escaped(&mut self) -> char {
        let first = self.hex();
        if first >= 0xD800 && first < 0xDC00 && self.byte(self.at) == b'\\' && self.byte(self.at + 1) == b'u' {
            let back = self.at;
            self.at += 2;
            let second = self.hex();
            if second >= 0xDC00 && second < 0xE000 {
                let code = 0x10000 + (first - 0xD800) * 1024 + (second - 0xDC00);
                return char::from_u32(code).unwrap_or('\u{fffd}');
            }
            if !self.failed {
                self.at = back;
            }
        }
        char::from_u32(first).unwrap_or('\u{fffd}')
    }

    fn hex(&mut self) -> u32 {
        let mut code = 0;
        let end = self.at + 4;
        while self.at < end {
            let digit = match self.byte(self.at) {
                c if c >= b'0' && c <= b'9' => c - b'0',
                c if c >= b'a' && c <= b'f' => c - b'a' + 10,
                c if c >= b'A' && c <= b'F' => c - b'A' + 10,
                _ => {
                    self.wrong();
                    return 0;
                }
            };
            code = code * 16 + digit as u32;
            self.at += 1;
        }
        code
    }
}
