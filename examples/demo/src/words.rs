//! Counts the words of a text.

use worker::Json;

const MOST_SHOWN: usize = 5;

/// How many characters and words there are, and which words come most often.
pub fn count(text: &str) -> Json {
    let mut words = Vec::new();
    for part in text.split_whitespace() {
        let word = part.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase();
        if !word.is_empty() {
            words.push(word);
        }
    }
    let total = words.len() as i64;
    words.sort();
    let mut most: Vec<(String, i64)> = Vec::new();
    for word in words.into_iter() {
        match most.last_mut() {
            Some((last, count)) if *last == word => *count = count.saturating_add(1),
            _ => most.push((word, 1)),
        }
    }
    // They are in the order of the alphabet, which this keeps among equals.
    most.sort_by(|one, other| other.1.cmp(&one.1));
    let most = most.iter().take(MOST_SHOWN);
    Json::object(vec![
        ("characters", Json::int(text.chars().count() as i64)),
        ("words", Json::int(total)),
        ("most", Json::List(most.map(|(word, count)| Json::List(vec![Json::text(word), Json::int(*count)])).collect())),
    ])
}

/// Undoes URL encoding. Gives nothing if this isn't a text.
pub fn decode(encoded: &str) -> Option<String> {
    let mut bytes = Vec::new();
    let mut rest = encoded.bytes();
    while let Some(byte) = rest.next() {
        bytes.push(match byte {
            b'%' => (digit(rest.next()?)? << 4) | digit(rest.next()?)?,
            b'+' => b' ',
            _ => byte,
        });
    }
    String::from_utf8(bytes).ok()
}

fn digit(byte: u8) -> Option<u8> {
    (byte as char).to_digit(16).map(|digit| digit as u8)
}
