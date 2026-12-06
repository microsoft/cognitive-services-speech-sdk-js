#!/usr/bin/env perl
#
# Copyright (c) Microsoft. All rights reserved.
# Licensed under the MIT license. See LICENSE.md file in the project root for full license information.
#
# Masks secret values with ***:
# - the "Key" values in secrets/test.subscriptions.regions.json (read from the file, not from the command line),
# - the values of the credential URL parameters Ocp-Apim-Subscription-Key and Authorization,
# - JSON Web Tokens.
#
# Usage:
#   some-command 2>&1 | perl ci/redact-secrets.pl     # filter a stream
#   perl ci/redact-secrets.pl file...                 # redact files in place
use strict;
use warnings;
use FindBin;

my $json = "$FindBin::Bin/../secrets/test.subscriptions.regions.json";
my @values;
if (open(my $fh, '<', $json)) {
    local $/;
    my $text = <$fh>;
    close($fh);
    @values = grep { length } ($text =~ /"Key"\s*:\s*"([^"]+)"/g);
}
my $literal = @values ? join('|', map { quotemeta } sort { length($b) <=> length($a) } @values) : '';

sub redact {
    my ($line) = @_;
    $line =~ s/$literal/***/gi if length $literal;
    $line =~ s/((?:Ocp-Apim-Subscription-Key|Authorization)=)[^&\s"'<>]+/$1***/gi;
    $line =~ s/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/***/g;
    return $line;
}

if (@ARGV) {
    $^I = '';
    while (<>) { print redact($_); }
} else {
    $| = 1;
    while (<STDIN>) { print redact($_); }
}
