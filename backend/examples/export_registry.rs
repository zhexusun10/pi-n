//! Offline POST inventory. Redirect stdout; never write browser bindings.
fn main() {
    let inventory = pi_n::api_contract::command_inventory();
    println!("{}", serde_json::to_string_pretty(&inventory).unwrap());
}
