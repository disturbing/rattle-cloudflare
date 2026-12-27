//! Owned JSON values. Keep construction and lookup separate from the codec so the source checker can prove them.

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

    pub fn as_bool(&self) -> Option<bool> {
        match self {
            Json::Bool(value) => Some(*value),
            _ => None,
        }
    }
}
