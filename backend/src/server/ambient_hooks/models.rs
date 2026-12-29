use super::*;

// Whitelist the two fields the author needs. Never persist provider metadata,
// account details or credentials. One line per model makes grep cheap.
fn reference(catalog: &Value) -> Result<String, String> {
    let mut lines = String::new();
    for row in catalog["models"].as_array().ok_or("Missing models")? {
        let (Some(provider), Some(id)) = (row["provider"].as_str(), row["id"].as_str()) else {
            continue;
        };
        if row["available"] != true {
            continue;
        }
        let levels: Vec<_> = row["thinkingLevels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        lines.push_str(
            &json!({"model":format!("{provider}/{id}"),"thinkingLevels":levels}).to_string(),
        );
        lines.push('\n');
    }
    Ok(lines)
}

pub(super) fn write_reference(root: &Path, directory: &Path) -> Result<PathBuf, String> {
    let catalog = crate::provider_auth::request(json!({"version":1,"operation":"catalog"}))?;
    let path = directory.join("models.jsonl");
    crate::path_safety::real_child_path(root, &path, true)?;
    crate::path_safety::write_file_no_follow(&path, reference(&catalog)?.as_bytes())?;
    Ok(crate::native::host_path(&path))
}

impl Definition {
    pub(super) fn model_changes(
        &self,
    ) -> impl Iterator<Item = (PiRole, Option<&str>, Option<&str>)> {
        [
            (PiRole::NodeAgent, &self.model, &self.thinking_level),
            (
                PiRole::Planner,
                &self.planner_model,
                &self.planner_thinking_level,
            ),
        ]
        .into_iter()
        .filter_map(|(role, model, level)| {
            let model = model.as_deref().map(str::trim).filter(|s| !s.is_empty());
            let level = level.as_deref().map(str::trim).filter(|s| !s.is_empty());
            (model.is_some() || level.is_some()).then_some((role, model, level))
        })
    }

    pub(super) fn model_catalog(&self) -> Result<Option<Value>, String> {
        if self.model_changes().next().is_none() {
            return Ok(None);
        }
        crate::provider_auth::request(json!({"version": 1, "operation": "catalog"})).map(Some)
    }

    pub(super) fn apply_models(
        &self,
        config: &mut Config,
        mode: Mode,
        catalog: &Value,
    ) -> Result<(), String> {
        self.select_models(config, mode, catalog, |profile| &mut profile.role_models)?;
        match mode {
            Mode::Compile => crate::runtime::validate_run_settings(config),
            // Only the execution profile survives a Direct opening. An
            // unrelated Planner configuration cannot invalidate the wake.
            Mode::Direct => ExecutionConfig::from(&*config).validate_model_selection(),
        }
    }

    pub(super) fn apply_execution_models(
        &self,
        config: &mut ExecutionConfig,
        catalog: &Value,
    ) -> Result<(), String> {
        self.select_models(config, Mode::Direct, catalog, |profile| &mut profile.role_models)?;
        config.validate_model_selection()
    }

    fn select_models<C: crate::engine::PiConfig>(
        &self,
        config: &mut C,
        mode: Mode,
        catalog: &Value,
        roles: fn(&mut C) -> &mut std::collections::BTreeMap<String, RoleModelConfig>,
    ) -> Result<(), String> {
        let models = catalog["models"]
            .as_array()
            .ok_or("Model catalog is unavailable")?;
        for (role, model, level) in self.model_changes() {
            let key = match role {
                PiRole::Planner if matches!(mode, Mode::Direct) => {
                    return Err("Planner model settings require a Compile conversation".into());
                }
                PiRole::Planner => "planner",
                _ => "nodeAgent",
            };
            // Keep the shared fallback intact so changing one role cannot change the other.
            let settings = roles(config).entry(key.into()).or_default();
            if let Some(model) = model {
                settings.model = model.into();
            }
            if let Some(level) = level {
                settings.thinking_level = Some(level.into());
            }
            let effective = PiModelConfig::resolve(role, config);
            if model.is_some_and(|m| m != effective.model)
                || level.is_some_and(|l| Some(l) != effective.thinking.as_deref())
            {
                return Err(format!(
                    "The requested {key} setting is overridden by the environment"
                ));
            }
            let entry = models
                .iter()
                .find(|entry| {
                    let (Some(provider), Some(id)) =
                        (entry["provider"].as_str(), entry["id"].as_str())
                    else {
                        return false;
                    };
                    entry["available"] == true && effective.model == format!("{provider}/{id}")
                })
                .ok_or_else(|| format!("Model unavailable for {key}: {}", effective.model))?;
            if let Some(level) = level {
                if !entry["thinkingLevels"]
                    .as_array()
                    .is_some_and(|levels| levels.iter().any(|v| v == level))
                {
                    return Err(format!(
                        "Thinking level {level} is unavailable for {}",
                        effective.model
                    ));
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ambient_compact_catalog_has_no_provider_metadata_or_unavailable_models() {
        let text = reference(&json!({"providers":[{"secret":"x"}], "models":[
            {"provider":"p","id":"one","available":true,"thinkingLevels":["max"],"key":"private"},
            {"provider":"p","id":"two","available":false}
        ]}))
        .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap(),
            json!({"model":"p/one","thinkingLevels":["max"]})
        );
    }

    #[test]
    fn validates_partial_selections_against_each_roles_model() {
        let config: Config = serde_json::from_value(json!({
            "repository":"/project", "model":"vendor/default",
            "roleModels":{"planner":{"model":"custom/vendor/plan","thinkingLevel":"high"}}
        }))
        .unwrap();
        let catalog = json!({"models":[
            {"provider":"vendor","id":"default","available":true,"thinkingLevels":["off","low"]},
            {"provider":"custom/vendor","id":"plan","available":true,"thinkingLevels":["medium","high"]},
            {"provider":"vendor","id":"offline","available":false,"thinkingLevels":["high"]}
        ]});
        let mut hook = test_definition(json!({"name":"Watch","on":"update","prompt":"Review"}));
        assert!(hook.model_catalog().unwrap().is_none());
        hook.thinking_level = Some("off".into());
        hook.planner_thinking_level = Some("medium".into());
        let mut changed = config.clone();
        hook.apply_models(&mut changed, Mode::Compile, &catalog)
            .unwrap();
        assert_eq!(changed.node_agent_settings().model, "vendor/default");
        assert_eq!(changed.role_models["planner"].model, "custom/vendor/plan");
        assert_eq!(
            changed.role_models["planner"].thinking_level.as_deref(),
            Some("medium")
        );
        assert!(hook
            .apply_models(&mut config.clone(), Mode::Direct, &catalog)
            .unwrap_err()
            .contains("Planner"));
        hook.planner_thinking_level = None;
        hook.thinking_level = Some("high".into());
        assert!(hook
            .apply_models(&mut config.clone(), Mode::Direct, &catalog)
            .unwrap_err()
            .contains("Thinking level high"));
        hook.thinking_level = None;
        hook.model = Some("vendor/offline".into());
        assert!(hook
            .apply_models(&mut config.clone(), Mode::Direct, &catalog)
            .unwrap_err()
            .contains("Model unavailable"));
    }
}
