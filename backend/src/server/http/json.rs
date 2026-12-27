//! Reject ambiguous JSON at the byte boundary, including escaped keys and
//! nested objects. Once a duplicate has been collected into a Value, it is
//! too late to tell which target the caller intended.
use serde::de::{Deserialize, Deserializer, Error, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};
use std::fmt;

pub(super) fn decode(bytes: &[u8]) -> Result<Value, String> {
    serde_json::from_slice::<Unique>(bytes).map(|v| v.0).map_err(|e| e.to_string())
}

struct Unique(Value);

impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(UniqueVisitor).map(Self)
    }
}

struct UniqueVisitor;

impl<'de> Visitor<'de> for UniqueVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("JSON with unique object fields")
    }

    fn visit_map<A: MapAccess<'de>>(self, mut input: A) -> Result<Value, A::Error> {
        let mut fields = Map::new();
        while let Some(key) = input.next_key::<String>()? {
            if fields.contains_key(&key) {
                return Err(A::Error::custom("Duplicate JSON field"));
            }
            fields.insert(key, input.next_value::<Unique>()?.0);
        }
        Ok(Value::Object(fields))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut input: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(item) = input.next_element::<Unique>()? {
            items.push(item.0);
        }
        Ok(Value::Array(items))
    }

    fn visit_unit<E: Error>(self) -> Result<Value, E> { Ok(Value::Null) }
    fn visit_bool<E: Error>(self, value: bool) -> Result<Value, E> { Ok(value.into()) }
    fn visit_str<E: Error>(self, value: &str) -> Result<Value, E> { Ok(value.into()) }
    fn visit_string<E: Error>(self, value: String) -> Result<Value, E> { Ok(value.into()) }
    fn visit_i64<E: Error>(self, value: i64) -> Result<Value, E> { Ok(value.into()) }
    fn visit_u64<E: Error>(self, value: u64) -> Result<Value, E> { Ok(value.into()) }
    fn visit_f64<E: Error>(self, value: f64) -> Result<Value, E> {
        Number::from_f64(value).map(Value::Number).ok_or_else(|| E::custom("Invalid JSON number"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_keys_are_rejected_before_target_or_receipt_selection() {
        for body in [
            r#"{"runId":"A","runId":"B"}"#,
            r#"{"operation":"poll","operat\u0069on":"execute"}"#,
            r#"{"config":{"autoApprove":false,"autoApprove":true}}"#,
            r#"{"nodes":[{"id":"first","id":"second"}]}"#,
        ] {
            assert!(decode(body.as_bytes()).unwrap_err().contains("Duplicate JSON field"));
        }
        let valid = r#"{"a":[-1,0,1.25,true,null,"a\nb",{"a":"ok"}]}"#.as_bytes();
        assert_eq!(decode(valid).unwrap(), serde_json::from_slice::<Value>(valid).unwrap());
        assert!(decode(b"{}{}").is_err());
    }
}
