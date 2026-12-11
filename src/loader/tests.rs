use std::path::{Path, PathBuf};

use crate::state::{ImportDirective, ImportPattern, ImportRule};

use super::compile::{
    CODE_CACHE_HITS, CODE_CACHE_MISSES, CODE_CACHE_REJECTS, compile_cached_builtin_module,
    seed_code_cache_for_test,
};
use super::registry::{
    BuiltinKind, EXPLICIT_BUILTINS, SOURCE_BUILTINS, all_builtins, builtin_source_path,
    find_builtin, resolve_builtin_relative,
};
use super::resolve::{
    checked_fs_path, effective_directive, lexical_fs_candidates, pathconf_result_folds_case,
    subtree_blocked, subtree_blocked_with_layers,
};

fn rule(pattern: &str, directive: ImportDirective) -> ImportRule {
    ImportRule {
        from: None,
        pattern: ImportPattern::parse(pattern),
        directive,
    }
}

#[test]
fn a_directory_is_blocked_only_when_nothing_beneath_it_is_allowed() {
    let rules = vec![
        rule("*", ImportDirective::Block),
        rule("/x/pub/a.ts", ImportDirective::Inherit),
        rule("/x/secret/*", ImportDirective::Block),
        rule("file:///x/secret/open/*", ImportDirective::Inherit),
    ];
    assert!(!subtree_blocked(&rules, None, "/x/", false));
    assert!(!subtree_blocked(&rules, None, "/x/pub/", false));
    assert!(subtree_blocked(&rules, None, "/y/", false));
    assert!(!subtree_blocked(&rules, None, "/x/secret/", false));
    assert!(subtree_blocked(&rules, None, "/x/secret/shut/", false));
    assert!(!subtree_blocked(&rules, None, "/x/secret/open/", false));
    assert!(!subtree_blocked(&[], None, "/x/", false));
}

#[test]
fn a_later_allow_in_another_case_opens_a_folded_directory() {
    let rules = vec![
        rule("/x/secret/*", ImportDirective::Block),
        rule("/x/SECRET/open/*", ImportDirective::Inherit),
    ];
    assert!(subtree_blocked(&rules, None, "/x/secret/", false));
    assert!(!subtree_blocked(&rules, None, "/x/Secret/", true));
    assert!(subtree_blocked(&rules, None, "/x/Secret/shut/", true));
}

#[test]
fn ancestor_block_cannot_be_shadowed_by_child_inherit_in_another_case() {
    // Parent (layer 1) blocks `/x/secret/*`; child (layer 2) adds
    // `Inherit("/x/SECRET/*")`; grandchild inherits both.
    let rules = vec![
        rule("/x/secret/*", ImportDirective::Block),
        rule("/x/SECRET/*", ImportDirective::Inherit),
    ];
    let layers = [1, 2];
    assert!(matches!(
        effective_directive(&rules, &layers, None, &["/x/SECRET/a.ts"], true),
        Some(ImportDirective::Block)
    ));
    assert!(subtree_blocked_with_layers(
        &rules,
        &layers,
        None,
        "/x/SECRET/",
        true
    ));
}

#[test]
fn private_source_under_deny_all_ancestor_stays_routed() {
    let rules = vec![
        rule("*", ImportDirective::Block),
        rule(
            "virtual-pkg",
            ImportDirective::Source {
                code: "export {};".to_string(),
                source_map: String::new(),
            },
        ),
    ];
    assert!(matches!(
        effective_directive(&rules, &[1], None, &["virtual-pkg"], false),
        Some(ImportDirective::Source { .. })
    ));
    // An explicit ancestor block on the same name still wins.
    let explicit = vec![
        rule("virtual-pkg", ImportDirective::Block),
        rule(
            "virtual-pkg",
            ImportDirective::Source {
                code: "export {};".to_string(),
                source_map: String::new(),
            },
        ),
    ];
    assert!(matches!(
        effective_directive(&explicit, &[1], None, &["virtual-pkg"], false),
        Some(ImportDirective::Block)
    ));
}

#[test]
fn shadowed_intermediate_allow_keeps_subtree_blocked() {
    let shadowed = vec![
        rule("/x/shadow/*", ImportDirective::Block),
        rule("/x/shadow/sub/*", ImportDirective::Inherit),
        rule("/x/shadow/sub/*", ImportDirective::Block),
    ];
    assert!(subtree_blocked(&shadowed, None, "/x/shadow/", false));
    assert!(subtree_blocked(&shadowed, None, "/x/shadow/", true));

    let shadowed_folded = vec![
        rule("/x/shadow/*", ImportDirective::Block),
        rule("/x/shadow/sub/*", ImportDirective::Inherit),
        rule("/x/SHADOW/SUB/*", ImportDirective::Block),
    ];
    assert!(!subtree_blocked(
        &shadowed_folded,
        None,
        "/x/shadow/",
        false
    ));
    assert!(subtree_blocked(&shadowed_folded, None, "/x/shadow/", true));

    // Partial re-block leaves sibling paths under sub/ open.
    let partial = vec![
        rule("/x/shadow/*", ImportDirective::Block),
        rule("/x/shadow/sub/*", ImportDirective::Inherit),
        rule("/x/shadow/sub/secret.ts", ImportDirective::Block),
    ];
    assert!(!subtree_blocked(&partial, None, "/x/shadow/", false));

    // Re-allow deeper inside a re-blocked prefix re-opens the directory.
    let reopened = vec![
        rule("/x/shadow/*", ImportDirective::Block),
        rule("/x/shadow/sub/*", ImportDirective::Inherit),
        rule("/x/shadow/sub/*", ImportDirective::Block),
        rule("/x/shadow/sub/open.ts", ImportDirective::Inherit),
    ];
    assert!(!subtree_blocked(&reopened, None, "/x/shadow/", false));

    // An exact block on the directory path itself does not block its subtree.
    let exact_dir = vec![rule("/x/shadow/", ImportDirective::Block)];
    assert!(!subtree_blocked(&exact_dir, None, "/x/shadow/", false));
}

#[test]
fn pathconf_result_fails_safe_on_errors() {
    assert_eq!(pathconf_result_folds_case(1, None), Some(false));
    assert_eq!(pathconf_result_folds_case(0, None), Some(true));
    assert_eq!(pathconf_result_folds_case(-1, None), Some(true));
    for err in [libc::EACCES, libc::EPERM, libc::EINVAL, libc::ENOTSUP] {
        assert_eq!(
            pathconf_result_folds_case(-1, Some(err)),
            Some(true),
            "errno {err} must fail safe to case-insensitive"
        );
    }
    assert_eq!(pathconf_result_folds_case(-1, Some(libc::ENOENT)), None);
    assert_eq!(pathconf_result_folds_case(-1, Some(libc::ENOTDIR)), None);
}

#[test]
fn lexical_candidates_preserve_symlink_prefix_and_matched_extension() {
    let candidates = lexical_fs_candidates(
        "/root/alias/secret/present",
        None,
        Path::new("/root"),
        false,
        Path::new("/root/real/secret/present.ts"),
    );
    assert_eq!(
        candidates,
        vec![
            PathBuf::from("/root/alias/secret/present"),
            PathBuf::from("/root/alias/secret/present.ts"),
        ]
    );
    // Extension already present is not duplicated, and `..` is collapsed.
    let with_ext = lexical_fs_candidates(
        "/tmp/dir/a/../SECRET/present.ts",
        None,
        Path::new("/tmp/dir"),
        false,
        Path::new("/private/tmp/dir/secret/present.ts"),
    );
    assert_eq!(with_ext, vec![PathBuf::from("/tmp/dir/SECRET/present.ts")]);

    // Defense-in-depth: checked_fs_path refuses a canonical path when the
    // pre-symlink lexical candidate (with matched extension) is blocked.
    let rules = vec![rule(
        "/root/alias/secret/present.ts",
        ImportDirective::Block,
    )];
    assert!(
        checked_fs_path(
            &rules,
            &[],
            None,
            PathBuf::from("/root/real/secret/present.ts"),
            &candidates,
        )
        .is_none()
    );
}

#[test]
fn generated_source_builtins_preserve_invariants() {
    assert!(
        SOURCE_BUILTINS.len() > 600,
        "expected hundreds of generated source builtins, found {}",
        SOURCE_BUILTINS.len()
    );

    // SOURCE_BUILTINS must be strictly sorted by specifier so binary search
    // and deterministic builds stay valid.
    for pair in SOURCE_BUILTINS.windows(2) {
        assert!(
            pair[0].0 < pair[1].0,
            "SOURCE_BUILTINS out of order or duplicate: {:?} >= {:?}",
            pair[0].0,
            pair[1].0
        );
    }

    // No overlap between explicit and generated builtin tables.
    for (explicit_spec, _) in EXPLICIT_BUILTINS {
        assert!(
            SOURCE_BUILTINS
                .binary_search_by_key(explicit_spec, |(s, _)| *s)
                .is_err(),
            "explicit builtin {explicit_spec:?} duplicated in SOURCE_BUILTINS"
        );
        assert!(find_builtin(explicit_spec).is_some());
    }

    // Every generated entry uses a valid scheme, keeps js/internal/* private,
    // excludes internal:main (compiled inline), and is found via find_builtin.
    for (spec, kind) in SOURCE_BUILTINS {
        assert!(
            spec.starts_with("fino:") || spec.starts_with("internal:"),
            "unexpected builtin scheme: {spec:?}"
        );
        assert_ne!(*spec, "internal:main");
        assert!(find_builtin(spec).is_some());
        match kind {
            BuiltinKind::Source { path, .. } => {
                if path.starts_with("internal/") {
                    assert!(
                        spec.starts_with("internal:"),
                        "js/{path} leaked into public fino:* surface as {spec:?}"
                    );
                }
            }
            BuiltinKind::Synthetic(_) => {
                panic!("SOURCE_BUILTINS must only contain source builtins: {spec:?}");
            }
        }
    }

    // Spot-check key public/internal boundaries, index barrels, and aliases.
    assert_eq!(builtin_source_path("fino:file"), Some("file/fs"));
    assert_eq!(builtin_source_path("fino:realm"), Some("realm/index"));
    assert_eq!(builtin_source_path("fino:net/http"), Some("net/http"));
    assert_eq!(
        builtin_source_path("fino:net/http/eventsource"),
        Some("globals/eventsource")
    );
    assert_eq!(
        builtin_source_path("internal:net/http/wire"),
        Some("net/http/index")
    );
    assert_eq!(
        builtin_source_path("internal:net/http/h2"),
        Some("net/http/h2")
    );
    assert_eq!(
        builtin_source_path("fino:data/arrow/cdata"),
        Some("data/arrow/cdata")
    );
    assert_eq!(builtin_source_path("fino:bench"), Some("test/bench"));
    assert_eq!(builtin_source_path("fino:test/bench"), Some("test/bench"));
    assert_eq!(
        builtin_source_path("internal:runtime/loop-backend"),
        Some("internal/runtime/loop-backend")
    );
    assert!(find_builtin("fino:profiler").is_some());
    assert!(find_builtin("fino:net/http/h2").is_none());
    assert!(find_builtin("fino:net/http/driver").is_none());
}

#[test]
fn resolve_builtin_relative_matches_linear_scan() {
    assert_eq!(
        resolve_builtin_relative("internal:realm/transport-port", "./envelope.ts"),
        Some("internal:realm/envelope")
    );
    assert_eq!(
        resolve_builtin_relative(
            "internal:realm/transport-port",
            "../../globals/messaging.ts"
        ),
        Some("internal:globals/messaging")
    );
    assert_eq!(
        resolve_builtin_relative("internal:realm/transport-port", "fino:bytes"),
        None
    );
    assert_eq!(
        resolve_builtin_relative("internal:realm/transport-port", "./does-not-exist.ts"),
        None
    );
    // Verify the O(1) reverse map agrees with the first-match linear scan for
    // every relative import pointing to a sibling in the same directory.
    let mut checked = 0usize;
    for (spec, kind) in all_builtins() {
        let BuiltinKind::Source { path, .. } = kind else {
            continue;
        };
        let Some((dir, file)) = path.rsplit_once('/') else {
            continue;
        };
        if dir != "internal/realm" {
            continue;
        }
        let rel = format!("./{file}.ts");
        let expected = all_builtins().find_map(|(candidate, _)| {
            (builtin_source_path(candidate) == Some(*path)).then_some(*candidate)
        });
        assert_eq!(resolve_builtin_relative(spec, &rel), expected);
        checked += 1;
    }
    assert!(checked > 0);
}

#[test]
fn builtin_code_cache_hits_across_isolates_and_recovers_from_rejection() {
    use std::sync::{Arc, atomic::Ordering};

    crate::runtime::init_v8();
    const TEST_SPEC: &str = "internal:code-cache-unit-test";
    const TEST_SRC: &str =
        "export function add(a, b) { return a + b; }\nexport const answer = add(20, 22);\n";

    let eval_in_fresh_isolate = || -> i32 {
        let mut isolate = v8::Isolate::new(
            v8::CreateParams::default()
                .array_buffer_allocator(crate::runtime::shared_allocator().clone()),
        );
        v8::scope!(let isolate_scope, &mut isolate);
        let context = v8::Context::new(isolate_scope, Default::default());
        let scope = &mut v8::ContextScope::new(isolate_scope, context);
        let module = compile_cached_builtin_module(scope, TEST_SPEC, TEST_SRC, None)
            .expect("module should compile");
        module
            .instantiate_module(scope, crate::loader::resolve_module_callback)
            .expect("module should instantiate");
        module.evaluate(scope).expect("module should evaluate");
        let ns = module
            .get_module_namespace()
            .to_object(scope)
            .expect("namespace object");
        let key = v8::String::new(scope, "answer").unwrap();
        ns.get(scope, key.into())
            .unwrap()
            .int32_value(scope)
            .unwrap()
    };

    // First Isolate: cache miss, populates process-wide bytecode cache.
    let misses_before = CODE_CACHE_MISSES.load(Ordering::Relaxed);
    assert_eq!(eval_in_fresh_isolate(), 42);
    assert!(CODE_CACHE_MISSES.load(Ordering::Relaxed) > misses_before);

    // Second Isolate: consumes cached bytecode without rejection.
    let hits_before = CODE_CACHE_HITS.load(Ordering::Relaxed);
    assert_eq!(eval_in_fresh_isolate(), 42);
    assert!(
        CODE_CACHE_HITS.load(Ordering::Relaxed) > hits_before,
        "second Isolate should hit the V8 bytecode cache"
    );

    // Corrupt the cached entry and verify V8 rejection falls back cleanly and
    // refreshes the cache for the next Isolate.
    seed_code_cache_for_test(TEST_SPEC, Arc::from(&[0xDE, 0xAD, 0xBE, 0xEF][..]));
    let rejects_before = CODE_CACHE_REJECTS.load(Ordering::Relaxed);
    assert_eq!(eval_in_fresh_isolate(), 42);
    assert!(
        CODE_CACHE_REJECTS.load(Ordering::Relaxed) > rejects_before,
        "corrupted cache entry must be detected as rejected"
    );

    let hits_after_refresh = CODE_CACHE_HITS.load(Ordering::Relaxed);
    assert_eq!(eval_in_fresh_isolate(), 42);
    assert!(
        CODE_CACHE_HITS.load(Ordering::Relaxed) > hits_after_refresh,
        "refreshed cache entry should produce a cache hit"
    );
}
