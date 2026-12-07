#!/usr/bin/env perl
#
# Copyright (c) Microsoft. All rights reserved.
# Licensed under the MIT license. See LICENSE.md file in the project root for full license information.
#
# Masks secret values with ***:
# - the "Key" values in secrets/test.subscriptions.regions.json (decoded JSON values, read from the file, not from the
#   command line),
# - the values of the credential URL parameters Ocp-Apim-Subscription-Key and Authorization,
# - JSON Web Tokens.
# Fails (exit code 2) when the JSON file cannot be read or parsed, or when a file cannot be read or written.
#
# Usage:
#   some-command 2>&1 | perl ci/redact-secrets.pl     # filter a stream
#   perl ci/redact-secrets.pl file...                 # redact files in place
#   perl ci/redact-secrets.pl --list-keys             # print the "Key" values, one per line
use strict;
use warnings;
use FindBin;
use IO::Handle;
use JSON::PP ();

sub fail { print STDERR "redact-secrets: $_[0]\n"; exit 2; }

my $json = "$FindBin::Bin/../secrets/test.subscriptions.regions.json";
open(my $jfh, '<:raw', $json) or fail("cannot read $json: $!");
my $text = do { local $/; <$jfh> };
close($jfh) or fail("cannot read $json: $!");
my $config = eval { JSON::PP->new->utf8->decode($text) };
fail("cannot parse $json") unless defined $config;

my @values;
sub collect {
    my ($node) = @_;
    if (ref $node eq 'HASH') {
        for my $name (sort keys %$node) {
            my $v = $node->{$name};
            if ($name eq 'Key' && defined $v && !ref $v) { push @values, $v if length $v; }
            else { collect($v); }
        }
    } elsif (ref $node eq 'ARRAY') {
        collect($_) for @$node;
    }
}
collect($config);
my %seen;
@values = grep { !$seen{$_}++ } @values;

if (@ARGV && $ARGV[0] eq '--list-keys') {
    binmode(STDOUT, ':utf8');
    print "$_\n" for @values;
    exit 0;
}

# Compare as bytes: the values are encoded as UTF-8, like the text that is read.
my @bytes = map { my $v = $_; utf8::encode($v); $v } @values;
my $literal = @bytes ? join('|', map { quotemeta } sort { length($b) <=> length($a) } @bytes) : '';

sub redact {
    my ($line) = @_;
    $line =~ s/$literal/***/gi if length $literal;
    $line =~ s/((?:Ocp-Apim-Subscription-Key|Authorization)=)[^&\s"'<>]+/$1***/gi;
    $line =~ s/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/***/g;
    return $line;
}

if (@ARGV) {
    for my $file (@ARGV) {
        open(my $in, '<:raw', $file) or fail("cannot read $file: $!");
        my $tmp = "$file.redact-tmp";
        open(my $out, '>:raw', $tmp) or fail("cannot write $tmp: $!");
        while (my $line = <$in>) {
            print {$out} redact($line) or do { unlink $tmp; fail("cannot write $tmp: $!") };
        }
        if ($in->error) { unlink $tmp; fail("cannot read $file"); }
        close($in) or do { unlink $tmp; fail("cannot read $file: $!") };
        close($out) or do { unlink $tmp; fail("cannot write $tmp: $!") };
        rename($tmp, $file) or do { unlink $tmp; fail("cannot replace $file: $!") };
    }
} else {
    binmode(STDIN, ':raw');
    binmode(STDOUT, ':raw');
    $| = 1;
    while (my $line = <STDIN>) {
        print redact($line) or fail("cannot write the output: $!");
    }
    fail("cannot read the input") if STDIN->error;
}