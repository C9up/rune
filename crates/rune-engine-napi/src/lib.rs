//! NAPI bindings for ream-validate.

use napi::bindgen_prelude::*;
use napi_derive::napi;
use rune_engine::FieldSchema;
use std::collections::HashMap;
use std::panic::catch_unwind;

/// A schema parsed once, to validate many payloads against it.
#[napi]
pub struct CompiledSchema {
    fields: HashMap<String, FieldSchema>,
}

#[napi]
impl CompiledSchema {
    /// Parse a schema description (JSON string) once.
    #[napi(constructor)]
    pub fn new(schema_json: String) -> Result<Self> {
        let fields = serde_json::from_str(&schema_json)
            .map_err(|e| Error::from_reason(format!("Invalid validation request: {}", e)))?;
        Ok(Self { fields })
    }

    /// Validate a payload (JSON string) against the compiled schema.
    #[napi]
    pub fn validate(&self, data_json: String) -> Result<String> {
        let result = catch_unwind(|| {
            let data: serde_json::Value = serde_json::from_str(&data_json)
                .map_err(|e| format!("Invalid validation request: {}", e))?;

            let validated = rune_engine::validate_fields(&self.fields, &data);

            serde_json::to_string(&validated).map_err(|e| format!("Serialization error: {}", e))
        });

        match result {
            Ok(Ok(json)) => Ok(json),
            Ok(Err(e)) => Err(Error::from_reason(e)),
            Err(_) => Err(Error::from_reason("Internal panic in validation engine")),
        }
    }
}
