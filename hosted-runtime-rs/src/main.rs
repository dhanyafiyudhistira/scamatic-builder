mod auth;
mod mqtt;
mod operation;
mod package;
mod runtime;
mod store;
mod telemetry;

use anyhow::{Context, Result, bail};
use std::{
    net::{Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::Arc,
};

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("Hosted runtime startup failed: {error:#}");
        std::process::exit(1);
    }
}

async fn run() -> Result<()> {
    let port: u16 = std::env::var("PORT")
        .unwrap_or_else(|_| "3000".into())
        .parse()
        .context("PORT must be a valid port")?;
    if std::env::args().nth(1).as_deref() == Some("--healthcheck") {
        reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(6))
            .build()?
            .get(format!("http://127.0.0.1:{port}/health/ready"))
            .send()
            .await?
            .error_for_status()?;
        return Ok(());
    }
    let root = std::env::var_os("RUNTIME_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let deployment = Arc::new(package::read(&root).await?);
    let dist = root.join("dist");
    tokio::fs::metadata(dist.join("index.html"))
        .await
        .context("Hosted frontend is missing")?;
    match std::env::args().nth(1).as_deref() {
        Some("--verify-package") => {
            println!(
                "Verified {} with Axum + Tokio ({} v{})",
                deployment.deployment_id,
                deployment.policy.name(),
                deployment.version_number
            );
            return Ok(());
        }
        Some(_) => bail!("Unknown hosted runtime option"),
        None => {}
    }
    let config = auth::Config::from_env(&deployment)?;
    let telemetry = telemetry::Telemetry::start(&deployment)?;
    let store = store::Store::connect(&deployment).await?;
    let bind_ip = if config.secure {
        Ipv4Addr::UNSPECIFIED
    } else {
        Ipv4Addr::LOCALHOST
    };
    let address = SocketAddr::from((bind_ip, port));
    let listener = tokio::net::TcpListener::bind(address)
        .await
        .context("Cannot bind hosted HTTP server")?;
    println!(
        "SCAMATIC hosted runtime axum-tokio ready on {}",
        listener.local_addr()?
    );
    let app = runtime::App::new(deployment, config, telemetry, store);
    axum::serve(listener, runtime::router(app.clone(), dist))
        .with_graceful_shutdown(async move {
            shutdown().await;
            app.close_streams();
        })
        .await?;
    Ok(())
}

async fn shutdown() {
    #[cfg(unix)]
    if let Ok(mut terminate) =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = terminate.recv() => {} }
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}
