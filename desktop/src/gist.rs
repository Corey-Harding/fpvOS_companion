//! A test catalog from a gist, for the window's page (its ?gist=, read by the
//! page's gist-catalog.js): from `--gist <id>` on the command line, or from a
//! `fpvos-companion://gist/<id>` link the system hands the app.
//!
//! Only a gist id (hex) and, optionally, a revision (hex) are taken: never a
//! page address, so neither can point the window at another site.

use tauri::Url;

/// The URL scheme the app registers (tauri.conf.json, plugins.deep-link).
pub const SCHEME: &str = "fpvos-companion";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GistRef {
    pub id: String,
    pub revision: Option<String>,
}

impl GistRef {
    /// As the page's ?gist= takes it: `<id>` or `<id>/<revision>`.
    pub fn text(&self) -> String {
        match &self.revision {
            Some(r) => format!("{}/{}", self.id, r),
            None => self.id.clone(),
        }
    }
}

fn hex(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `<id>` or `<id>/<revision>` (a gist id is 20 or 32 hex digits; a revision
/// a commit, 7 to 40), also as a gist's address
/// (https://gist.github.com/<owner>/<id>[/<revision>]).
pub fn parse_ref(value: &str) -> Option<GistRef> {
    let v = value.trim().trim_end_matches('/');
    let path = match Url::parse(v) {
        Ok(u) if u.scheme() == "https" && u.host_str() == Some("gist.github.com") => {
            // <owner>/<id>[/<revision>]: the owner dropped
            let parts: Vec<&str> = u.path_segments()?.filter(|p| !p.is_empty()).collect();
            match parts.as_slice() {
                [_, id] => id.to_string(),
                [_, id, rev] => format!("{id}/{rev}"),
                _ => return None,
            }
        }
        Ok(_) => return None,
        Err(_) => v.to_string(),
    };
    let mut parts = path.split('/');
    let id = parts.next()?.to_ascii_lowercase();
    let revision = parts.next().map(str::to_ascii_lowercase);
    if parts.next().is_some() || !hex(&id, 20, 32) || revision.as_deref().is_some_and(|r| !hex(r, 7, 40)) {
        return None;
    }
    Some(GistRef { id, revision })
}

/// `fpvos-companion://gist/<id>[/<revision>]`, as the system hands it over.
pub fn parse_link(link: &str) -> Option<GistRef> {
    let u = Url::parse(link.trim()).ok()?;
    if u.scheme() != SCHEME || u.query().is_some() || u.fragment().is_some() {
        return None;
    }
    // "gist" is the URL's host, the rest its path
    if u.host_str()? != "gist" {
        return None;
    }
    parse_ref(u.path().trim_start_matches('/'))
}

/// The value of `--gist` among the arguments, if any (`--gist=<id>` too).
pub fn arg(args: &[String]) -> Option<Result<GistRef, String>> {
    let value = args.iter().enumerate().find_map(|(i, a)| {
        if a == "--gist" {
            Some(args.get(i + 1).cloned().unwrap_or_default())
        } else {
            a.strip_prefix("--gist=").map(str::to_string)
        }
    })?;
    Some(parse_ref(&value).ok_or_else(|| format!("--gist: not a gist id: {value:?}")))
}

/// A link among the arguments (Windows and Linux start the app with it).
pub fn link_arg(args: &[String]) -> Option<&String> {
    args.iter().skip(1).find(|a| a.starts_with(&format!("{SCHEME}:")))
}

/// The page with the test catalog: its ?gist= set, on the Flasher.
pub fn page_with(page: &Url, gist: &GistRef) -> Url {
    let mut u = page.clone();
    let kept: Vec<(String, String)> = page.query_pairs().filter(|(k, _)| k != "gist").map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    u.query_pairs_mut().clear().extend_pairs(kept).append_pair("gist", &gist.text());
    u.set_fragment(Some("flasher"));
    u
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "fc761769b66a51ab279f9867cb078e93";

    #[test]
    fn links() {
        let g = parse_link(&format!("fpvos-companion://gist/{ID}")).unwrap();
        assert_eq!((g.id.as_str(), g.revision), (ID, None));
        assert_eq!(parse_link(&format!("fpvos-companion://gist/{ID}/")).unwrap().id, ID);
        let pinned = parse_link(&format!("fpvos-companion://gist/{ID}/dc4d203")).unwrap();
        assert_eq!(pinned.text(), format!("{ID}/dc4d203"));
        assert_eq!(parse_link(&format!("FPVOS-COMPANION://gist/{}", ID.to_uppercase())).unwrap().id, ID);
        for bad in [
            format!("fpvos-companion://page/{ID}"),
            format!("fpvos-companion://gist/{ID}?page=https://example.com"),
            format!("fpvos-companion://gist/{ID}#x"),
            format!("fpvos-companion://gist/{ID}/dc4d203/more"),
            "fpvos-companion://gist/https://example.com".into(),
            "fpvos-companion://gist/not-hex-at-all-zzzzzzzzzz".into(),
            "fpvos-companion://gist/abc".into(),
            format!("https://gist.github.com/x/{ID}"),
            format!("other://gist/{ID}"),
        ] {
            assert_eq!(parse_link(&bad), None, "{bad}");
        }
    }

    #[test]
    fn option() {
        let args = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(arg(&args(&["app"])), None);
        assert_eq!(arg(&args(&["app", "--gist", ID])).unwrap().unwrap().id, ID);
        assert_eq!(arg(&args(&["app", &format!("--gist={ID}/dc4d203")])).unwrap().unwrap().text(), format!("{ID}/dc4d203"));
        assert_eq!(arg(&args(&["app", "--gist", &format!("https://gist.github.com/gehee/{ID}")])).unwrap().unwrap().id, ID);
        assert!(arg(&args(&["app", "--gist"])).unwrap().is_err());
        assert!(arg(&args(&["app", "--gist", "https://example.com/x"])).unwrap().is_err());
        assert_eq!(link_arg(&args(&["app", &format!("fpvos-companion://gist/{ID}")])).map(String::as_str), Some(format!("fpvos-companion://gist/{ID}").as_str()));
        assert_eq!(link_arg(&args(&["fpvos-companion://x"])), None);
    }

    #[test]
    fn page() {
        let g = parse_ref(ID).unwrap();
        let live = Url::parse("https://gehee.github.io/fpvOS_companion/").unwrap();
        assert_eq!(page_with(&live, &g).as_str(), format!("https://gehee.github.io/fpvOS_companion/?gist={ID}#flasher"));
        let local = Url::parse("http://localhost:8782/?dev&gist=0123456789abcdef0123#home").unwrap();
        assert_eq!(page_with(&local, &g).as_str(), format!("http://localhost:8782/?dev=&gist={ID}#flasher"));
    }
}
