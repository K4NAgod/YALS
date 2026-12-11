package validator

import "testing"

func TestValidateInput(t *testing.T) {
	cases := []struct {
		in   string
		want InputType
	}{
		{"1.1.1.1", IPAddress},
		{"1.1.1.1:443", IPAddress},
		{"2001:db8::1", IPAddress},
		{"[2001:db8::1]:8080", IPAddress},
		{"example.com", Domain},
		{"sub.example.co.uk:80", Domain},
		{"xn--fiqs8s.com", Domain},

		{"", InvalidInput},
		{" 1.1.1.1", InvalidInput},
		{"1.1.1.1 ", InvalidInput},
		{"1.1.1.1\n", InvalidInput},
		{"\nexample.com", InvalidInput},
		{"example.com\treboot", InvalidInput},
		{"1.1.1.1;id", InvalidInput},
		{"$(id).com", InvalidInput},
		{"-oProxyCommand=x", InvalidInput},
		{"example", InvalidInput},
		{"1.1.1.1:", InvalidInput},
		{"[::1]:", InvalidInput},
		{"1.1.1.1:0", InvalidInput},
		{"1.1.1.1:65536", InvalidInput},
		{"1.1.1.1:+80", InvalidInput},
		{"1.1.1.1:8a", InvalidInput},
		{"[2001:db8::1", InvalidInput},
		{"fe80::1%eth0", InvalidInput},
		{"-example.com", InvalidInput},
	}
	for _, c := range cases {
		if got := ValidateInput(c.in); got != c.want {
			t.Errorf("ValidateInput(%q) = %v, want %v", c.in, got, c.want)
		}
	}
}

func TestValidateInputLength(t *testing.T) {
	long := ""
	for len(long) < 300 {
		long += "a"
	}
	if ValidateInput(long+".com") != InvalidInput {
		t.Fatal("over-long target must be rejected")
	}
}
