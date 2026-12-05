package source

// All lists every system the scraper publishes, roughly by population served.
// IDs are file names and localStorage keys: never rename one once published.
func All() []System {
	return []System{
		SFPL(),
		BiblioCommons("sjpl", "San José Public Library", "SJPL", "https://www.sjpl.org/events", "sjpl"),
		BiblioCommons("oakland", "Oakland Public Library", "OPL", "https://oaklandlibrary.org/events", "oaklandlibrary"),
		BiblioCommons("sccl", "Santa Clara County Library District", "SCCLD", "https://sccld.org/events", "sccl"),
		BiblioCommons("ccclib", "Contra Costa County Library", "CCCL", "https://ccclib.org/events", "ccclib"),
		BiblioCommons("aclibrary", "Alameda County Library", "ACL", "https://aclibrary.org/events", "aclibrary"),
		BiblioCommons("smcl", "San Mateo County Libraries", "SMCL", "https://smcl.org/events", "smcl"),
		BiblioCommons("marin", "Marin County Free Library", "MCFL", "https://marinlibrary.org/events", "marinlibrary"),
		BiblioCommons("paloalto", "Palo Alto City Library", "PACL", "https://library.cityofpaloalto.org/events", "paloalto"),
	}
}
