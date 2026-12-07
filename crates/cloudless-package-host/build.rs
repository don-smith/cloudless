fn main() {
    println!(
        "cargo:rustc-env=CLOUDLESS_HOST_TARGET={}",
        std::env::var("TARGET").expect("Cargo provides TARGET")
    );
}
