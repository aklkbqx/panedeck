use std::env;

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let sim = env::var("PANEDECK_HW_SIM").map(|v| v == "1").unwrap_or(false);

    match args.first().map(|s| s.as_str()) {
        Some("stdio") => {
            panedeck_hw::run_stdio_daemon(sim);
        }
        Some("relay") => {
            std::process::exit(panedeck_hw::relay::run_relay_cli(&args[1..], sim));
        }
        Some("discover") => {
            if sim {
                println!("{}", panedeck_hw::dispatch_once(&args, true));
            } else {
                println!("{}", panedeck_hw::relay::run_discover_cli(&args[1..]));
            }
        }
        _ => {
            println!("{}", panedeck_hw::dispatch_once(&args, sim));
        }
    }
}
