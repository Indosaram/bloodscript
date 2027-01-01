# BloodScript grammar

This file is the contract for the lexer, parser, and printer. `.bls` and `.blsx` use the same grammar; `view` items and markup are accepted only in `.blsx`. BloodScript is garbage collected, so there is no ownership syntax.

## Lexical rules
- Source is UTF-8. Spans are byte offsets, `start` inclusive and `end` exclusive. Lines and columns are derived from spans and start at 1; columns count bytes.
- Comments: `//` to the end of the line; `///` documents the next item. Comments are kept as trivia for the printer.
- A newline ends a statement unless the current token is a binary operator, `,`, `.`, `=>`, `=`, `->`, or an open `(` or `[`, or the next token is `.`, `??`, `&&`, `||`, or `|>`. `;` is not part of the language.
- Identifiers: `[A-Za-z_][A-Za-z0-9_]*`. Types, enum variants, services, and views start with an uppercase letter; everything else starts with lowercase or `_`.
- Integers: decimal, `0x`, `0b`, with `_` separators. Floats need digits on both sides of the point; an exponent is optional. Suffixes: `i32`, `u32`, `i64`, `u64`, `f64`.
- Strings: `"..."` with `\n \r \t \\ \" \$ \u{...}` escapes and `${expr}` interpolation. There are no single-quoted strings.
- Keywords: `fn async await let var return if else match for in while break continue struct enum trait impl type import export extern module needs provide with view client signal derived effect resource test property fail fails try catch true false`. `effect`, `signal`, `derived`, `resource`, `module`, `client`, `with`, `property`, and `as` are keywords only where the grammar expects them.

## Items
```text
file       = { import } { item }
import     = "import" "{" iname { "," iname } "}" "from" STRING       iname = name [ "as" name ]
item       = { attr } [ "export" ] ( fn | struct | enum | trait | impl | alias | const | extern | layer | view | test )
attr       = "@" IDENT [ "(" [ attr_arg { "," attr_arg } ] ")" ]      attr_arg = [ IDENT "=" ] literal
fn         = [ "async" ] "fn" IDENT generics "(" params ")" [ "->" type ] effects block
generics   = [ "<" gparam { "," gparam } ">" ]                         gparam = "effect" IDENT | IDENT [ ":" type { "+" type } ]
params     = [ param { "," param } ]                                   param = IDENT ":" type [ "=" expr ]
effects    = [ "needs" eset ] [ "fails" type ]                         eset = "{" [ name { "," name } ] "}" | IDENT
struct     = "struct" IDENT generics "{" { IDENT ":" type [ "=" expr ] sep } "}"
enum       = "enum" IDENT generics "{" { IDENT [ "(" type { "," type } ")" | "{" fields "}" ] sep } "}"
trait      = "trait" IDENT generics "{" { fn_signature } "}"
impl       = "impl" generics type [ "for" type ] "{" { fn } "}"
alias      = "type" IDENT generics "=" type
const      = "let" IDENT ":" type "=" expr
extern     = "extern" "module" STRING "{" { { attr } fn_signature | { attr } "type" IDENT } "}"
layer      = "provide" IDENT "for" name "{" { fn } "}"
view       = "view" IDENT generics "(" params ")" [ "needs" eset ] [ "client" "needs" eset ] block
test       = "test" STRING effects block | "property" STRING "(" params ")" effects block
```
`sep` is a newline or a comma. Top-level functions and views must spell out parameter types, return types, and effects; an omitted effect set is empty. `fn_signature` is `fn` without a block.

## Types
```text
type  = name [ "<" type { "," type } ">" ] | "(" [ type { "," type } ] ")" | fn_type | type "?"
fn_type = [ "async" ] "Fn" "(" [ type { "," type } ] ")" "->" type effects
```
`T?` means `Option<T>`. Lists are `List<T>`; tuples have two or more types; `()` is unit.

## Statements and expressions
```text
block  = "{" { stmt } [ expr ] "}"
stmt   = ("let" | "var") pattern [ ":" type ] "=" expr [ "else" block ]
       | "signal" IDENT [ ":" type ] "=" expr | "derived" IDENT [ ":" type ] "=" expr
       | "resource" IDENT [ ":" type ] "=" expr | "effect" block
       | place assign_op expr | "return" [ expr ] | "fail" expr | "break" | "continue"
       | "for" pattern "in" expr block | "while" expr block | expr
expr   = closure | if | match | provide | try | binary
if     = "if" cond block [ "else" ( if | block ) ]        cond = expr | "let" pattern "=" expr
match  = "match" expr "{" { pattern [ "if" expr ] "=>" expr sep } "}"
provide= "provide" name { "," name } block               try = "try" block "catch" "{" { pattern "=>" expr sep } "}"
closure= [ "async" ] "fn" "(" [ IDENT [ ":" type ] { "," ... } ] ")" [ "->" type ] effects block
pattern= "_" | literal | IDENT | variant [ "(" patterns ")" | "{" fields [ ".." ] "}" ] | "(" patterns ")" | pattern "|" pattern
```
Struct literals are `Name { a: 1, b, ..base }`. They are not allowed directly in an `if`, `while`, `for`, or `match` header; use parentheses. `await e` is a prefix operator. After `.` an integer names a tuple position: `t.0`, `t.0.1`. `e?` propagates failure.

Precedence, loosest first; all are left-associative except where noted: `|>`, `??` (right), `||`, `&&`, `== !=` and `< <= > >=` (not chainable), `..` and `..=` (not chainable), `|`, `^`, `&`, `<< >>`, `+ -`, `* / %`, prefix `! - await`, postfix call, index, field, and `?`.
Assignment operators: `= += -= *= /= %=`.

## Markup
```text
markup  = "<" tag { mattr } ( "/>" | ">" { child } "</" tag ">" )
tag     = lowercase IDENT { "-" IDENT } | uppercase IDENT
mattr   = mname [ "=" ( STRING | "{" expr "}" ) ]       mname = IDENT { "-" IDENT } | "on" ":" IDENT | "bind" ":" IDENT | "class" ":" IDENT
child   = TEXT | "{" expr "}" | markup
```
Markup starts where an expression may start and `<` is followed directly by a letter. `<For>`, `<Show>`, `<Suspense>`, `<Portal>`, and `<Island>` are ordinary uppercase tags given meaning by the checker. Runs of whitespace that contain a newline collapse away; other whitespace is text. Void HTML elements must use `/>`.

## Diagnostics and recovery
Every diagnostic has a stable code, a span, and a message. Codes: `E_LEX_CHAR`, `E_LEX_STRING`, `E_LEX_NUMBER`, `E_EXPECTED`, `E_UNCLOSED`, `E_TAG_MISMATCH`, `E_VIEW_FILE`, `E_CHAINED_OP`, `E_TOO_DEEP`. After an error the parser skips to the next statement, item keyword, or matching closer. Nesting deeper than 256 reports `E_TOO_DEEP`. The parser never traps.


## 0.2.0 Grammar Additions

### Import Aliases & Re-Exports

Named imports and re-exports support optional `as` aliasing.

```ebnf
ImportDecl       ::= "import" "{" ImportSpec ("," ImportSpec)* ","? "}" "from" StringLit
ImportSpec       ::= Ident ("as" Ident)?

ReexportDecl     ::= "export" "{" ExportSpec ("," ExportSpec)* ","? "}" "from" StringLit
ExportSpec       ::= Ident ("as" Ident)?
```

```bls
import { A as B, C } from "./mod.bls"
export { X, Y as Z } from "./mod.bls"
```

### Parameterized `provide` Layers

A `provide` declaration may accept runtime parameters and declare transitive service dependencies via `needs`. A call-site `provide` expression accepts one or more comma-separated layer applications (or bare layer names) before its scoped block.

```ebnf
ProvideDecl      ::= "export"? "provide" Ident ParamList?
                     "for" TypeRef NeedsClause? "{" FnDecl* "}"

NeedsClause      ::= "needs" "{" TypeRef ("," TypeRef)* ","? "}"

ProvideExpr      ::= "provide" ProvideItem ("," ProvideItem)* Block
ProvideItem      ::= Ident ArgList?
```

```bls
provide DbPool(url: str) for Db needs { Log } {
    // service method implementations
}

provide DbPool(env_url), StdLog {
    run_app()
}
```

### Rich `extern module` Declarations

`extern module` declarations may be exported and contain attributed function bindings, constructor bindings, instance methods, property bindings, and branded JS class handle types.

```ebnf
ExternModuleDecl ::= "export"? "extern" "module" StringLit "{" ExternItem* "}"

ExternItem       ::= ExternFnDecl
                   | ExternNewDecl
                   | ExternMethodDecl
                   | ExternPropDecl
                   | ExternTypeDecl

ExternAttr       ::= "@" "js_name" "(" StringLit ")"
                   | "@" "default"
                   | "@" "trusted_extern"

ExternFnDecl     ::= ExternAttr* "async"? "fn" Ident TypeParams? ParamList
                     ("->" TypeRef)? FailsClause?
ExternNewDecl    ::= ExternAttr* "new" "fn" Ident TypeParams? ParamList
                     "->" TypeRef FailsClause?
ExternMethodDecl ::= ExternAttr* "async"? "method" "fn" Ident TypeParams?
                     "(" "self" ":" TypeRef ("," Param)* ","? ")"
                     ("->" TypeRef)? FailsClause?
ExternPropDecl   ::= ExternAttr* "prop" "fn" Ident "(" ")" "->" TypeRef FailsClause?
ExternTypeDecl   ::= ("@" "js_class" "(" StringLit ")")? "type" Ident TypeParams?
```

### Markup 0.2.0

- **Hyphen-digit names**: Tag names, attribute names, and directive suffixes permit ASCII digits immediately following hyphens (e.g., `<my-2d-chart>`, `class:mt-4`, `data-step-1`).
- **XML/SVG colon attributes**: Colon-qualified `xlink:*` and `xml:*` attributes (`xlink:href`, `xml:lang`, `xml:space`) are parsed as namespaced XML/SVG attributes rather than BloodScript directives.
- **Fragments, directives & spreads**: `<>...</>` fragments, `style:*` (including CSS custom properties `style:--var`), `prop:*`, attribute spreads `{...attrs}`, and event listeners with pipe-delimited modifiers `on:event|passive|capture|once`.
- **Built-in control & document elements**: `<Key value={expr}>`, `<ErrorBoundary fallback={fn(err) { ... }}>`, `<Head>`, `<JsonLd data={expr}/>`, `<For each={items} key={...} fallback={...}>{fn(item, i) { ... }}</For>`, `<Suspense error={fn(err, retry) { ... }}>`, and `<Island on="interaction"|"media:..."|"client_only">`.
